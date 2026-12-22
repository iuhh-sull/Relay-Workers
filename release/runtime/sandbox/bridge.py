"""Only runs in the private Linux mount and network namespaces."""
import hashlib, uuid, base64, io, json, os, pathlib, signal, subprocess, sys, tempfile, shutil
import contextlib, errno, fcntl, re, select, shlex, socket, stat, time
import threading
from concurrent.futures import ThreadPoolExecutor
try:
    import zlib
except ImportError:
    zlib = None

root = pathlib.Path('/work')
CODEX = '/usr/local/bin/codex'
PRIVATE_LOOPBACK = os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1'
WORKSPACE_CLI = os.environ.get('RELAY_WORKSPACE_CLI') == '1'
PACKAGES = os.environ.get('RELAY_PACKAGES') == '1'
PACKAGE_REASON = None
registry_service = None
GPU_REASON = os.environ.get('RELAY_GPU_REASON', 'disabled')
GPU_MINIMUM = os.environ.get('RELAY_GPU_MIN_MIB', '0')

def landlock_abi():
    import ctypes
    return ctypes.CDLL(None).syscall(444, 0, 0, 1) if os.uname().machine == 'x86_64' else -1


def configure_downloads():
    global PRIVATE_LOOPBACK, PACKAGES, PACKAGE_REASON
    # Some WSL2 kernels have filesystem rules but no TCP port rules.
    # Keep offline tools usable. Both native and MCP subprocesses must
    # inherit the *effective* policy before any command is accepted.
    registry_only = os.environ.pop('RELAY_REGISTRY_ONLY', '') == '1'
    if PACKAGES and PRIVATE_LOOPBACK and registry_only and landlock_abi() == 3:
        PRIVATE_LOOPBACK = PACKAGES = False
        os.environ['RELAY_PRIVATE_LOOPBACK'] = os.environ['RELAY_PACKAGES'] = '0'
        PACKAGE_REASON = 'landlock'


def error_code(exc):
    if isinstance(exc, BlockingIOError):
        return 'approval_pending'
    if isinstance(exc, UnicodeDecodeError):
        return 'not_utf8_text'
    if isinstance(exc, FileNotFoundError):
        return 'not_found'
    if isinstance(exc, PermissionError):
        return 'permission_denied'
    if isinstance(exc, OSError):
        return {28:'storage_full',40:'outside_work_dir',20:'outside_work_dir',
                104:'offline',111:'offline',32:'offline'}.get(exc.errno, 'bridge_error')
    if isinstance(exc, ValueError):
        return {'invalid relative path':'outside_work_dir', 'hidden path':'path_dot_prefix_forbidden',
                'file too large':'file_too_large_32mb','regular file required':'outside_work_dir',
                'tool journal full':'journal_full','missing write permission':'missing_write_permission',
                'method disabled':'tool_disabled','invalid arguments':'invalid_arguments',
                'step request too large':'step_too_large',
                'invalid argv size':'invalid_argv_32k',
                'image decoder unavailable':'image_decoder_unavailable',
                'invalid image':'invalid_image',
                'image too large':'image_too_large',
                'edit not found':'edit_not_found','edit ambiguous':'edit_ambiguous',
                'patch rejected':'patch_rejected','patch conflict':'patch_conflict',
                'patch incomplete':'patch_incomplete',
                'invalid range':'invalid_range',
                'page changed':'page_changed',
                'invalid command decision':'invalid_poll'}.get(str(exc),'invalid_arguments')
    return 'invalid_arguments' if isinstance(exc,(TypeError, KeyError)) else 'bridge_error'


# Mirror shared/copy-path.ts, including the distinction between an allowed
# directory and a file that may be read, written, patched or collected.
_reserved = re.compile(r'^(?:credentials?|auth|settings|secrets?|passwords?|tokens?|config\.toml|'
                       r'id_rsa|id_ed25519|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)', re.I | re.ASCII)
_dangerous = re.compile(r'\.(?:dpapi|pem|key|pfx|p12|kdbx|env|lnk|url|bat|cmd|vbs|com|scr|'
                        r'exe|dll|msi|reg|hta|cpl|sys)$', re.I | re.ASCII)


_source_module = re.compile(r'(?:auth|settings)\.(?:[cm]?[jt]sx?|pyi?|vue|svelte|go|rs|java|kt|cs|rb|php|swift|[ch](?:pp)?)', re.I | re.ASCII)


def copy_parts(name, directory=False):
    if not isinstance(name, str) or not name or re.search(r'[<>:"\\|?*\x00-\x1f]', name):
        raise ValueError('invalid relative path')
    name = name.removeprefix(str(root) + '/')
    parts = name.split('/')
    while parts and parts[0] == '.':
        parts.pop(0)
    if not parts or len('/'.join(parts).encode('utf-16-le')) > 400:
        raise ValueError('invalid relative path')
    agents = parts.index('.agents') if '.agents' in parts else -1
    if agents >= 0:
        depth = len(parts) - agents
        if (depth > 1 and parts[agents+1] != 'skills') or (not directory and depth < 4):
            raise ValueError('hidden path')
    for index, part in enumerate(parts):
        folder = directory or index < len(parts)-1
        if not part or part.endswith(('.', ' ')) or part.lower() == 'node_modules':
            raise ValueError('invalid relative path')
        if part.startswith('.') and index != agents and (folder or part not in ('.gitignore','.editorconfig','.gitattributes')):
            raise ValueError('hidden path')
        allowed = part.lower() == ('auth' if folder else 'settings.css') or (not folder and _source_module.fullmatch(part))
        if _dangerous.search(part) or (not allowed and _reserved.match(part)):
            raise ValueError('invalid relative path')
    return parts


@contextlib.contextmanager
def parent(name, create=False, *, directory=False):
    """Walk only real directories beneath the mounted copy. Never follow a link."""
    parts = copy_parts(name, directory)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for part in parts[:-1]:
            if create:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, parts[-1]
    finally:
        os.close(fd)


@contextlib.contextmanager
def directory(path):
    if not path:
        yield None
        return
    with parent(path, directory=True) as (fd, leaf):
        child = os.open(leaf, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        try:
            yield child
        finally:
            os.close(child)


def regular(st):
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise ValueError('regular file required')


def read_copy(name, limit, truncate=False):
    with parent(name) as (fd, leaf):
        source = os.open(leaf, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
        with os.fdopen(source, 'rb') as stream:
            entry = os.fstat(source)
            regular(entry)
            if not truncate and entry.st_size > limit:
                raise ValueError('file too large')
            data = stream.read(limit if truncate else limit + 1)
            if not truncate and len(data) != entry.st_size:
                raise ValueError('file changed')
            return data


def image_preview(name):
    # Open once using the same no-follow directory walk as read_file. Never
    # give a pathname, arbitrary format handler or raw file bytes to the CLI.
    data = read_copy(name, 33554432)
    try:
        from PIL import Image, ImageOps
    except ImportError:
        raise ValueError('image decoder unavailable') from None
    try:
        with Image.open(io.BytesIO(data), formats=('PNG', 'JPEG', 'WEBP', 'GIF')) as src:
            if src.width * src.height > 25000000 or max(src.size) > 32768:
                raise Image.DecompressionBombError()
            src.thumbnail((1600, 1600))
            pixels = ImageOps.exif_transpose(src).convert('RGBA')
    except Image.DecompressionBombError:
        raise ValueError('image too large') from None
    except (OSError, ValueError, SyntaxError, KeyError):
        raise ValueError('invalid image') from None
    # Re-encode only the visible pixels. Drop EXIF, text, trailing bytes and
    # hidden RGB under transparent pixels. Prefer lossless output for text.
    preview = Image.new('RGB', pixels.size, 'white')
    preview.paste(pixels, mask=pixels.getchannel('A'))
    output = io.BytesIO()
    preview.save(output, format='PNG')
    media = 'image/png'
    if output.tell() > 768 * 1024:
        output = io.BytesIO()
        preview.save(output, format='JPEG', quality=82)
        media = 'image/jpeg'
    return {'type':'image', 'mimeType':media, 'data':base64.b64encode(output.getvalue()).decode('ascii')}


# The host checks complete tool results. A page can split a match into
# unrecognisable fragments, including a manually selected column. Guard the
# intersecting spans in source coordinates, without moving the next cursor.
# Match the host's ECMAScript whitespace without changing ASCII word
# boundaries (in particular, U+FEFF is a space and U+0085 is not).
_space = r'\x09-\x0d\x20\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
_page_token = re.compile(
    r'(?<!\w)(?:(?:sk|pk|ghp|gho|ghs|github_pat|hf)[_-][\w-]{10,}|'
    r'AKIA[A-Z0-9]{16}\b|'
    rf'Bearer[{_space}]+[^{_space}"\x27,;]+|https?://[^{_space}/@]+:[^{_space}/@]+@[^{_space}/]+)',
    re.ASCII | re.I)
_page_column = re.compile(r'(?:sk|pk)_(?!(?:live|test|prod|secret)_)[a-z]{2,8}_[a-z]{2,8}',re.ASCII)
_page_assignment = re.compile(
    r'\b(?:authorization|cookie|password|passwd|api[_-]?key|secret|(?:access|refresh|id)[_-]?token)'
    rf'(?![{_space}]*:[{_space}]*(?:string|number|boolean|unknown|never|null|undefined)[{_space}]*[,;}})])'
    rf'["\x27]?[{_space}]*[:=][{_space}]*(?P<value>"[^"\r\n]*"|\x27[^\x27\r\n]*\x27|[^\r\n]+)',re.ASCII | re.I)
_page_example = re.compile(
    r'(?:""|\x27\x27|["\x27]?\[redacted\]["\x27]?|process\.env\.[a-z_]\w*|'
    r'(?:os\.environ|process\.env)\[\s*["\x27]\w+["\x27]\s*\]|'
    r'(?:os\.getenv|os\.environ\.get)\(\s*["\x27]\w+["\x27]\s*\))\s*[,;]?',re.ASCII | re.I)
_page_private = re.compile(r'-----BEGIN ([A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE))-----.*?(?:-----END \1-----|\Z)',re.S)


# Only positions, never source text. Bound both the number of revisions
# and the number of matches retained for a revision.
_page_spans = {}


def private_spans(data):
    # Required literals are a prefilter only. Always use original coordinates
    # for the actual match, even when Unicode case folding changes the length.
    if '-----BEGIN ' in data:
        for m in _page_private.finditer(data):
            yield m.span()
    probe = data.lower() if len(data) > 262144 and data.isascii() else None
    if probe is None or any(s in probe for s in ('sk','pk','gh','github_pat','hf','akia','bearer','http')):
        for m in _page_token.finditer(data):
            if not _page_column.fullmatch(data, m.start(), m.end()):
                yield m.span()
    if probe is None or any(s in probe for s in ('authorization','cookie','passw','api','secret','token')):
        for m in _page_assignment.finditer(data):
            if not _page_example.fullmatch(m.group('value').strip()):
                yield m.span()


def protect_page(data, start, text, meta, version):
    stop = start + len(text)
    if not text or (not start and stop == len(data)):
        return text
    # Search whole values, including whitespace and line breaks between a
    # label and its value. A fixed amount of overlap is not sufficient.
    masks = []
    spans = _page_spans.get(version)
    fresh = [] if spans is None else None
    for left, right in private_spans(data) if spans is None else spans:
        if fresh is not None:
            if len(fresh) < 4096:
                fresh.append((left,right))
            else:
                fresh = None
        if left < start < right or left < stop < right:
            masks.append((max(left,start)-start,min(right,stop)-start))
    if fresh is not None:
        if len(_page_spans) >= 8:
            _page_spans.pop(next(iter(_page_spans)), None)
        _page_spans[version] = tuple(fresh)
    if masks:
        meta['masked'] = True
        chars = list(text)
        for a,b in masks:
            for i in range(a,b):
                if chars[i] not in '\r\n':
                    chars[i] = '*'
        return ''.join(chars)
    return text


def read_page(args):
    expected = args.get('page_version')
    if 'page_version' in args and (not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected)):
        raise ValueError('invalid arguments')
    # Fingerprint the bytes actually paged. Equal length and mtime do not
    # identify a revision. Never reopen the path to compute the validator.
    raw = read_copy(args['path'], 33554432)
    version = hashlib.sha256(raw).hexdigest()
    if expected is not None and expected != version:
        raise ValueError('page changed')
    data = raw.decode('utf-8')
    del raw
    total = data.count('\n') + int(bool(data) and not data.endswith('\n'))
    first = args.get('start_line', 1)
    last = min(total, args.get('end_line', total))
    column = args.get('start_column', 1)
    if first > max(total, 1) or last < first and total:
        raise ValueError('invalid range')
    # Search by chunks so a 32 MiB file of blank lines cannot allocate
    # millions of Python strings. Line numbers and columns are 1-based.
    def offset(start, count):
        while count > 0 and start < len(data):
            end = min(start + 65536, len(data))
            n = data.count('\n', start, end)
            if n < count:
                count -= n
                start = end
                continue
            for _ in range(count):
                start = data.index('\n', start, end) + 1
            break
        return start
    start = offset(0, first-1)
    if column > 1 and (start + column > len(data) or '\n' in data[start:start+column-1]):
        raise ValueError('invalid range')
    start += column - 1
    end = offset(start, max(0, last-first+1))
    text = data[start:min(end, start+65534)]
    if len(json.dumps(text, ensure_ascii=False).encode()) > 65536:
        lo, hi = 0, len(text)
        while lo < hi:
            mid=(lo+hi+1)//2
            if len(json.dumps(text[:mid],ensure_ascii=False).encode())<=65536:
                lo=mid
            else:
                hi=mid-1
        text=text[:lo]
    meta = dict(total_lines=total, start_line=first, start_column=column, truncated=start+len(text)<end)
    if meta['truncated'] and '\n' in text:
        text = text[:text.rindex('\n')+1]
    if start+len(text) < len(data):
        next_line = first+text.count('\n')
        next_column = column+len(text) if '\n' not in text else len(text)-text.rindex('\n')
        meta['next'] = dict(start_line=next_line, start_column=next_column)
        # Old adapters reject unknown arguments. Keep next unchanged and
        # emit a guarded continuation only inside the requested range.
        if meta['truncated']:
            meta['resume'] = dict(path=args['path'], page_version=version, **meta['next'])
            if 'end_line' in args:
                meta['resume']['end_line'] = args['end_line']
    return protect_page(data, start, text, meta, version), meta


def edit_copy(name, old, new):
    if not old:
        raise ValueError('invalid arguments')
    text = read_copy(name, 33554432).decode('utf-8')
    position = text.find(old)
    if position < 0:
        raise ValueError('edit not found')
    if position != text.rfind(old):
        raise ValueError('edit ambiguous')
    write_copy(name, (text[:position] + new + text[position+len(old):]).encode())
    return {'ok':True,'replacements':1}


def make_tool_runnable(stream, data=None):
    # The copy protocol carries bytes, never host permissions. Apply the
    # owner execute bit to the private inode before publishing a replacement.
    # This includes MCP edits and patch results as well as initial staging.
    if not WORKSPACE_CLI:
        return
    if data is None:
        stream.flush()
        data = os.pread(stream.fileno(), 4, 0)
    if data.startswith((b'#!', b'\x7fELF')):
        os.fchmod(stream.fileno(), 0o700)


def write_copy(name, data):
    if len(data) > 33554432:
        raise ValueError('file too large')
    with parent(name, True) as (fd, leaf):
        try:
            regular(os.stat(leaf, dir_fd=fd, follow_symlinks=False))
        except FileNotFoundError:
            pass
        temp = '.staging-' + uuid.uuid4().hex
        target = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(target, 'wb') as stream:
                stream.write(data)
                make_tool_runnable(stream, data)
            os.replace(temp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
        except BaseException:
            os.unlink(temp, dir_fd=fd)
            raise


def patch_copy(patch):
    """Let the pinned Codex binary apply hunks to private, link-free snapshots.

    Only generated names reach its file directives. The ordinary copy API
    still mediates every read, replacement and deletion, including moves.
    """
    if not isinstance(patch, str) or '\x00' in patch or len(patch.encode()) > 33554432:
        raise ValueError('invalid arguments')
    lines = patch.strip().replace('\r\n', '\n').split('\n')
    if lines[0] != '*** Begin Patch' or lines[-1] != '*** End Patch':
        raise ValueError('patch rejected')
    targets = {}
    headers = ('*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ')
    for i in range(1, len(lines)-1):
        line = lines[i]
        if not line.lstrip().startswith('***') or line == '*** End of File':
            continue
        prefix = next((p for p in headers if line.startswith(p)), None)
        if not prefix:
            raise ValueError('patch rejected')
        name = '/'.join(copy_parts(line[len(prefix):].strip()))
        alias = targets.setdefault(name, 'file-' + str(len(targets)))
        lines[i] = prefix + alias
    if not 1 <= len(targets) <= 500:
        raise ValueError('patch rejected')
    # A regular file and one of its descendants cannot both be targets.
    for name in targets:
        if any(str(p) in targets for p in pathlib.PurePosixPath(name).parents):
            raise ValueError('patch conflict')

    def snapshot(name):
        try:
            return read_copy(name, 33554432)
        except FileNotFoundError:
            return None

    def digest(data):
        return hashlib.sha256(data).digest() if data is not None else None

    with tempfile.TemporaryDirectory(prefix='relay-patch-') as scratch:
        work = pathlib.Path(scratch)
        before, changes = {}, {}
        total = 0
        for name, alias in targets.items():
            data = snapshot(name)
            before[name] = digest(data)
            if data is not None:
                total += len(data)
                if total > 67108864:
                    raise ValueError('file too large')
                (work / alias).write_bytes(data)
        # Codex dispatches its official apply_patch implementation by argv[0].
        # Use stdin so patches are never interpreted by a shell or argv-limited.
        result = subprocess.run(['apply_patch'], executable=CODEX, input='\n'.join(lines).encode(),
                                cwd=work, env=dict(HOME=scratch, CODEX_HOME=scratch, TMPDIR=scratch,
                                                   PATH='/usr/local/bin:/usr/bin:/bin', LC_ALL='C'),
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        if result.returncode:
            raise ValueError('patch rejected')
        total = 0
        for name, alias in targets.items():
            path = work / alias
            data = path.read_bytes() if path.exists() else None
            if data is not None:
                total += len(data)
                if len(data) > 33554432 or total > 67108864:
                    raise ValueError('file too large')
            if digest(data) != before[name]:
                changes[name] = data
        if any(digest(snapshot(name)) != original for name, original in before.items()):
            raise ValueError('patch conflict')
        # Commit new destinations before removing the source of a move.
        committed = False
        try:
            for name, data in sorted(changes.items(), key=lambda entry: entry[1] is None):
                if data is None:
                    with parent(name) as (fd, leaf):
                        regular(os.stat(leaf, dir_fd=fd, follow_symlinks=False))
                        os.unlink(leaf, dir_fd=fd)
                else:
                    write_copy(name, data)
                committed = True
        except (ValueError, OSError):
            if committed:
                raise ValueError('patch incomplete')
            raise
        return dict(ok=True, changed=list(changes))


# Only the host bridge process remembers the initial identities. Nothing in
# the writable project (including a forged mtime) is a checkpoint manifest.
staged_files = {}


def staged_identity(entry):
    return (entry.st_dev, entry.st_ino, entry.st_mode, entry.st_nlink,
            entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)


def remember_staged(q):
    name = q['name']
    staged_files.pop(name, None)
    checkpoint = q.get('checkpoint_id')
    if not checkpoint or terminal or candidate:
        return
    with parent(name) as (fd, leaf):
        entry = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        regular(entry)
        staged_files[name] = (checkpoint, staged_identity(entry))


def block_fields(q):
    name, offset, size = q['name'], q['offset'], q['size']
    data = base64.b64decode(q['data'], validate=True)
    if (type(offset) is not int or type(size) is not int or
            not 0 <= offset < size <= 16 * 1024**3 or
            len(data) != min(size - offset, 2 * 1024**2)):
        raise ValueError('invalid arguments')
    return name, offset, size, data


def put_block(q):
    # Host-only staging, before any shell or CLI can observe a partial copy.
    if terminal or candidate:
        raise ValueError('invalid arguments')
    if 'clone_from' in q:
        return clone_staged(q)
    name, offset, size, data = block_fields(q)
    with parent(name, True) as (fd, leaf):
        flags = os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW
        flags |= os.O_APPEND if offset else os.O_CREAT | os.O_EXCL
        target = os.open(leaf, flags, 0o600, dir_fd=fd)
        with os.fdopen(target, 'ab') as stream:
            st = os.fstat(target)
            regular(st)
            if st.st_size != offset:
                raise ValueError('invalid arguments')
            stream.write(data)
            if offset + len(data) == size:
                make_tool_runnable(stream, None if offset else data)
    if offset+len(data) == size:
        remember_staged(q)
        if q.get('checkpoint_id'):
            return {'next':size, 'clone_staged':1}
    return {'next':offset+len(data)}


def copy_digest(name, size):
    with parent(name) as (fd, leaf):
        source = os.open(leaf, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
        with os.fdopen(source, 'rb') as stream:
            st = os.fstat(source)
            regular(st)
            if st.st_size != size or size > 16*1024**3:
                raise ValueError('file changed')
            digest = hashlib.sha256()
            remaining = size
            while remaining:
                data = stream.read(min(remaining, 2*1024**2))
                if not data:
                    raise ValueError('file changed')
                digest.update(data)
                remaining -= len(data)
            if os.fstat(source).st_ctime_ns != st.st_ctime_ns:
                raise ValueError('file changed')
            return digest.hexdigest()


def clone_staged(q):
    """Reuse only a verified input in this mount, before launching a CLI."""
    if set(q) != {'op', 'name', 'size', 'clone_from', 'sha256', 'checkpoint_id'}:
        raise ValueError('invalid arguments')
    origin, name, size, checkpoint = q['clone_from'], q['name'], q['size'], q['checkpoint_id']
    if (not checkpoint or type(size) is not int or not 0 < size <= 16 * 1024**3 or
            origin == name or not re.fullmatch(r'[a-f0-9]{64}', q['sha256'])):
        raise ValueError('invalid arguments')
    with parent(origin) as (source_dir, source_leaf), parent(name, True) as (folder, leaf):
        src = os.open(source_leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_dir)
        with os.fdopen(src, 'rb') as source:
            st = os.fstat(src)
            regular(st)
            identity = staged_identity(st)
            if st.st_size != size or staged_files.get(origin) != (checkpoint, identity):
                raise ValueError('file changed')
            flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CREAT | os.O_EXCL
            dest = os.open(leaf, flags, 0o600, dir_fd=folder)
            try:
                with os.fdopen(dest, 'wb') as target:
                    try:
                        fcntl.ioctl(dest, getattr(fcntl, 'FICLONE', 0x40049409), src)
                        method = 'reflink'
                    except OSError as exc:
                        if exc.errno not in (errno.EINVAL, errno.ENOTTY, errno.EOPNOTSUPP,
                                            errno.EXDEV, errno.ENOSYS, errno.EPERM):
                            raise
                        target.truncate(0)
                        shutil.copyfileobj(source, target, 2 * 1024**2)
                        method = 'copy'
                    make_tool_runnable(target)
                # A byte-for-byte clone with a matching hash also authenticates
                # its source. Both files must remain independent regular inodes.
                digest = copy_digest(name, size)
                if digest != q['sha256'] or staged_identity(os.fstat(src)) != identity:
                    raise ValueError('file changed')
                remember_staged(q)
                return {'next':size, 'method':method, 'sha256':digest}
            except Exception:
                os.unlink(leaf, dir_fd=folder)
                raise


# A live CLI may create or change the destination during transfer. An
# unnamed inode in the private /work mount is never a partially visible
# project file. linkat publishes it atomically, and cannot replace a name.
sync_pending = None


def discard_sync():
    global sync_pending
    upload, sync_pending = sync_pending, None
    if upload:
        upload['stream'].close()


def publish_sync(upload, expected, previous=None):
    stream, name, size = upload['stream'], upload['name'], upload['size']
    if upload['hash'].hexdigest() != expected:
        raise ValueError('invalid arguments')
    stream.flush()
    make_tool_runnable(stream)
    before = os.fstat(stream.fileno())
    if before.st_nlink or before.st_size != size:
        raise ValueError('file changed')
    conflict = dict(ok=False, next=size, conflict=True)
    with parent(name, 'base_identity' not in upload) as (fd, leaf):
        if previous is not None:
            # A refreshed copy may have been edited or removed since enqueue.
            # Keep the old file until the complete incoming file is verified.
            try:
                current = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
                regular(current)
                if 'base_identity' in upload and staged_identity(current) != upload['base_identity']:
                    return conflict
                digest = copy_digest(name, current.st_size)
                if digest not in (previous, expected):
                    return conflict
                if staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False)) != staged_identity(current):
                    return conflict
                if digest == expected:
                    return dict(ok=True, next=size, identical=True)
                temp = '.relay-sync-' + uuid.uuid4().hex
                os.link('/proc/self/fd/' + str(stream.fileno()), temp,
                        dst_dir_fd=fd, follow_symlinks=True)
                try:
                    if staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False)) != staged_identity(current):
                        return conflict
                    os.replace(temp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
                    temp = None
                finally:
                    if temp:
                        os.unlink(temp, dir_fd=fd)
                entry = os.fstat(stream.fileno())
                if (entry.st_nlink != 1 or entry.st_size != size or entry.st_mtime_ns != before.st_mtime_ns or
                        staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False)) != staged_identity(entry)):
                    return conflict
                staged_files.pop(name, None)
                if upload['checkpoint']:
                    staged_files[name] = (upload['checkpoint'], staged_identity(entry))
                return dict(ok=True, next=size, refreshed=True)
            except (ValueError, OSError):
                return conflict
        try:
            # The source fd belongs to this bridge. No host path or
            # caller-supplied link target is accepted.
            os.link('/proc/self/fd/' + str(stream.fileno()), leaf,
                    dst_dir_fd=fd, follow_symlinks=True)
        except FileExistsError:
            entry = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or entry.st_size != size:
                return conflict
            try:
                if copy_digest(name, size) != expected:
                    return conflict
            except (ValueError, OSError):
                return conflict
            result = dict(ok=True, next=size, identical=True)
        else:
            entry = os.fstat(stream.fileno())
            if (entry.st_nlink != 1 or entry.st_size != size or
                    entry.st_mtime_ns != before.st_mtime_ns):
                return conflict
            result = dict(ok=True, next=size, added=True)
        observed = staged_identity(entry)
        if staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False)) != observed:
            return conflict
        staged_files.pop(name, None)
        if upload['checkpoint']:
            staged_files[name] = (upload['checkpoint'], observed)
        return result


def sync_literal_size(copies, size, limit):
    """Each instruction copies source bytes into a disjoint target interval."""
    if type(copies) is not list or not 1 <= len(copies) <= 64:
        raise ValueError('invalid arguments')
    source_end = target_end = 0
    remaining = size
    for entry in copies:
        if type(entry) is not list or len(entry) != 3 or any(type(v) is not int for v in entry):
            raise ValueError('invalid arguments')
        src, dst, count = entry
        if (src < source_end or dst < target_end or count <= 0 or
                src + count > limit or dst + count > size):
            raise ValueError('invalid arguments')
        source_end, target_end = src + count, dst + count
        remaining -= count
    return remaining


def sync_xor_mask(text, size, limit):
    if zlib is None or not isinstance(text, str) or len(text) > 4 * ((limit + 2) // 3):
        raise ValueError('invalid arguments')
    packed = base64.b64decode(text, validate=True)
    if len(packed) > limit or base64.b64encode(packed).decode('ascii') != text:
        raise ValueError('invalid arguments')
    try:
        stream = zlib.decompressobj()
        # A zero max_length would disable the bound. One extra byte detects overflow.
        mask = stream.decompress(packed, size + 1)
    except zlib.error as error:
        raise ValueError('invalid arguments') from error
    if len(mask) != size or not stream.eof or stream.unused_data or stream.unconsumed_tail:
        raise ValueError('invalid arguments')
    return mask


def sync_delta(q):
    """Host-only refresh. Never create a missing base or trust a pathname alone."""
    discard_sync()
    ranged = 'copies' in q
    sparse = 'xor_zlib' in q
    fields = {'op', 'name', 'checkpoint_id', 'sha256', 'previous_sha256', 'size', 'data'}
    if sparse:
        fields.add('xor_zlib')
    else:
        fields.update(('copies',) if ranged else ('prefix_bytes', 'suffix_bytes'))
    if set(q) != fields or '/'.join(copy_parts(q['name'])) != q['name']:
        raise ValueError('invalid arguments')
    size = q['size']
    checkpoint, expected, previous = q['checkpoint_id'], q['sha256'], q['previous_sha256']
    limit = 1024**2
    if (type(size) is not int or not 0 <= size <= limit or
            not isinstance(checkpoint, str) or not 1 <= len(checkpoint) <= 128 or
            any(not isinstance(x, str) or not re.fullmatch('[a-f0-9]{64}', x) for x in (expected, previous))):
        raise ValueError('invalid arguments')
    if sparse:
        if type(q['xor_zlib']) is not int or q['xor_zlib'] != 1:
            raise ValueError('invalid arguments')
        mask = sync_xor_mask(q['data'], size, limit)
    elif ranged:
        copies = q['copies']
        length = sync_literal_size(copies, size, limit)
    else:
        prefix, suffix = q['prefix_bytes'], q['suffix_bytes']
        if any(type(x) is not int or x < 0 for x in (prefix, suffix)) or prefix + suffix > size:
            raise ValueError('invalid arguments')
        length = size - prefix - suffix
    if not sparse:
        if not isinstance(q['data'], str) or len(q['data']) != 4 * ((length + 2) // 3):
            raise ValueError('invalid arguments')
        literals = base64.b64decode(q['data'], validate=True)
        if len(literals) != length or base64.b64encode(literals).decode('ascii') != q['data']:
            raise ValueError('invalid arguments')
    name = q['name']
    conflict = dict(ok=False, next=size, conflict=True)
    try:
        with parent(name) as (fd, leaf):
            identity = staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False))
            base = read_copy(name, limit)
            if staged_identity(os.stat(leaf, dir_fd=fd, follow_symlinks=False)) != identity:
                return conflict
    except (ValueError, OSError):
        return conflict
    actual = hashlib.sha256(base).hexdigest()
    if actual not in (previous, expected):
        return conflict
    if sparse:
        if len(base) != size:
            raise ValueError('invalid arguments')
        # On replay the same mask must recover the exact previous version.
        literals = (int.from_bytes(base, 'little') ^ int.from_bytes(mask, 'little')).to_bytes(size, 'little')
        if actual == expected:
            if hashlib.sha256(literals).hexdigest() != previous:
                raise ValueError('invalid arguments')
            return dict(ok=True, next=size, identical=True)
        copies = ()
    elif not ranged:
        if prefix + suffix > len(base):
            raise ValueError('invalid arguments')
        copies = ((0, 0, prefix), (len(base)-suffix, size-suffix, suffix))
    data = bytearray()
    used = 0
    for src, dst, count in copies:
        # On replay only the verified target exists. Its unchanged ranges
        # are already in target positions, possibly beyond the old offsets.
        start = dst if actual == expected else src
        if start + count > len(base):
            raise ValueError('invalid arguments')
        gap = dst - len(data)
        data.extend(literals[used:used+gap])
        used += gap
        data.extend(base[start:start+count])
    data.extend(literals[used:])
    if len(data) != size:
        raise ValueError('invalid arguments')
    if actual == expected:
        if data != base:
            raise ValueError('invalid arguments')
        return dict(ok=True, next=size, identical=True)
    temp = os.open(root, os.O_TMPFILE | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(temp, 'wb') as stream:
        stream.write(data)
        upload = dict(name=name, size=size, stream=stream, hash=hashlib.sha256(data),
                      checkpoint=checkpoint, base_identity=identity)
        try:
            return publish_sync(upload, expected, previous)
        except (FileNotFoundError, NotADirectoryError):
            return conflict


def sync_copy(q):
    """Host only, one file in flight. Terminal polls may interleave blocks."""
    global sync_pending
    try:
        block = q['op'] == 'sync_block'
        fields = {'op', 'name', 'data', 'checkpoint_id', 'sha256', 'previous_sha256'}
        if block:
            fields.update(('size', 'offset'))
        if set(q) - fields or '/'.join(copy_parts(q['name'])) != q['name']:
            raise ValueError('invalid arguments')
        checkpoint = q.get('checkpoint_id')
        if checkpoint is not None and (not isinstance(checkpoint, str) or not 1 <= len(checkpoint) <= 128):
            raise ValueError('invalid arguments')
        if block:
            name, offset, size, data = block_fields(q)
        else:
            name, offset = q['name'], 0
            data = base64.b64decode(q['data'], validate=True)
            size = len(data)
            if size > 33554432:
                raise ValueError('file too large')
        end = offset + len(data)
        if 'previous_sha256' in q and (end != size or not re.fullmatch('[a-f0-9]{64}', q['previous_sha256'])):
            raise ValueError('invalid arguments')
        if end == size and not re.fullmatch('[a-f0-9]{64}', q.get('sha256', '')):
            raise ValueError('invalid arguments')
        if not offset:
            discard_sync()
            temp = os.open(root, os.O_TMPFILE | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            sync_pending = dict(name=name, size=size, stream=os.fdopen(temp, 'wb'),
                                hash=hashlib.sha256(), checkpoint=checkpoint)
        upload = sync_pending
        if (not upload or upload['name'] != name or upload['size'] != size or
                upload['stream'].tell() != offset or
                checkpoint and upload['checkpoint'] not in (None, checkpoint)):
            raise ValueError('invalid arguments')
        if checkpoint:
            upload['checkpoint'] = checkpoint
        upload['stream'].write(data)
        upload['hash'].update(data)
        if end < size:
            return {'next':end}
        result = publish_sync(upload, q['sha256'], q.get('previous_sha256'))
        discard_sync()
        return result
    except BaseException:
        discard_sync()
        raise


def check_argv(argv):
    if (not isinstance(argv, list) or not 1 <= len(argv) <= 256 or
            any(not isinstance(a, str) or '\x00' in a for a in argv) or not argv[0].strip()):
        raise ValueError('invalid arguments')
    if sum(len(a.encode()) + 1 for a in argv) > 32768:
        raise ValueError('invalid argv size')


def run(c, seconds, *, structured=False, stop=None, cwd=None, cancelled=None, gpu_probe=False):
    runner = pathlib.Path(__file__).resolve().with_name('command.py')
    if structured:
        check_argv(c)
        data = json.dumps(c, ensure_ascii=False, separators=(',', ':')).encode()
    else:
        data = c.encode('utf-8')
    with tempfile.TemporaryDirectory(prefix='relay-command-') as scratch, tempfile.TemporaryFile() as log:
        environment = dict(HOME=scratch, TMPDIR=scratch, TMP=scratch, TEMP=scratch,
                           PATH='/usr/local/bin:/usr/bin:/bin', LC_ALL='C',
                           OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='2', PYTHONDONTWRITEBYTECODE='1',
                           SYCL_CONFIG_FILE_NAME='/dev/null',
                           PYTHONUTF8='1', GIT_CONFIG_NOSYSTEM='1')
        if PRIVATE_LOOPBACK:
            environment['RELAY_PRIVATE_LOOPBACK'] = '1'
        if WORKSPACE_CLI and not gpu_probe:
            environment['RELAY_WORKSPACE_CLI'] = '1'
        if PACKAGES and not gpu_probe:
            environment['RELAY_PACKAGES'] = '1'
        if (gpu_probe and GPU_REASON == 'candidate') or os.environ.get('RELAY_GPU_ACTIVE') == '1':
            environment['RELAY_GPU_ACTIVE'] = '1'
        receive, notify = os.pipe()
        with os.fdopen(receive, 'rb') as ack:
            try:
                args = ['/usr/bin/python3', '-I', '-B', str(runner), str(notify)]
                if structured:
                    args.append('--argv')
                with directory(cwd) as folder:
                    if folder is not None:
                        environment['RELAY_COMMAND_CWD_FD'] = str(folder)
                    p = subprocess.Popen(args,
                                         stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT,
                                         env=environment, close_fds=True,
                                         pass_fds=(notify,) if folder is None else (notify, folder),
                                         start_new_session=True, cwd=root)
            finally:
                os.close(notify)
            expired = interrupted = False
            try:
                if stop is None and cancelled is None:
                    p.communicate(input=data, timeout=seconds or None)
                else:
                    end = time.monotonic() + seconds if seconds else None
                    while True:
                        try:
                            p.communicate(input=data, timeout=0.15)
                            break
                        except subprocess.TimeoutExpired:
                            data = None
                            if cancelled is not None and cancelled.is_set() or stop is not None and stop.exists():
                                interrupted = True
                                if stop is not None:
                                    stop.unlink(missing_ok=True)
                                break
                            if end and time.monotonic() >= end:
                                expired = True
                                break
            except subprocess.TimeoutExpired:
                expired = True
            finally:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                p.wait()
                p.stdin.close()
            if ack.read(1) != b'1':
                log.seek(0)
                reason = log.read(128).decode('ascii','ignore').strip()
                if reason not in ('invalid_argv_32k','landlock_unavailable','seccomp_unavailable','command_setup_failed'):
                    reason = 'command_setup_failed'
                return dict(code=126, timeout=expired, stdout=reason + ': Command isolation unavailable. No command ran.',
                            truncated=False, isolated=False)
        log.seek(0)
        out = log.read(24577)
        return dict(code=p.returncode, timeout=expired, interrupted=interrupted, stdout=out[:24576].decode('utf-8','replace'),
                    truncated=len(out)>24576, isolated=True)


CUDA_PROBE = """
import ctypes as c, json, sys
driver = c.CDLL('/usr/lib/wsl/lib/libcuda.so.1')
count, device, name, total = c.c_int(), c.c_int(), c.create_string_buffer(128), c.c_size_t()
if (driver.cuInit(0) or driver.cuDeviceGetCount(c.byref(count)) or not 1 <= count.value <= 256 or
        driver.cuDeviceGet(c.byref(device), 0) or driver.cuDeviceGetName(name, len(name), device) or
        driver.cuDeviceTotalMem_v2(c.byref(total), device)):
    raise SystemExit(1)
ctx, free = c.c_void_p(), c.c_size_t()
error = driver.cuDevicePrimaryCtxRetain(c.byref(ctx), device)
if error:
    raise SystemExit(2 if error == 2 else 1)
if driver.cuCtxSetCurrent(ctx) or driver.cuMemGetInfo_v2(c.byref(free), c.byref(total)):
    raise SystemExit(1)
if free.value < int(sys.argv[1]) * 1048576:
    raise SystemExit(2)
print(json.dumps([count.value, name.value.decode('ascii'), total.value // 1048576, free.value // 1048576]))
"""


def gpu_info(isolated):
    """Probe the same Landlock, seccomp and driver path as workspace commands."""
    os.environ.pop('RELAY_GPU_ACTIVE', None)
    reason = GPU_REASON if GPU_REASON in ('driver', 'image', 'disabled') else 'probe'
    unavailable = dict(gpu_access=False, gpu_reason=reason, gpu_count=0)
    if not isolated or GPU_REASON != 'candidate':
        return unavailable
    try:
        if not re.fullmatch(r'0|[1-9][0-9]{0,6}', GPU_MINIMUM) or int(GPU_MINIMUM) > 1048576:
            return unavailable
        result = run(['/usr/bin/python3', '-I', '-B', '-c', CUDA_PROBE, GPU_MINIMUM], 8, structured=True, gpu_probe=True)
        if result['isolated'] and not result['timeout'] and result['code'] == 2:
            return dict(unavailable, gpu_reason='vram')
        if not result['isolated'] or result['code'] or result['timeout'] or result['truncated']:
            return unavailable
        count, name, memory, free = json.loads(result['stdout'])
        if (type(count) is not int or not 1 <= count <= 256 or type(memory) is not int or
                not 1 <= memory <= 1048576 or type(free) is not int or not int(GPU_MINIMUM) <= free <= memory or
                not re.fullmatch(r'[ A-Za-z0-9()._+/-]{1,100}', name)):
            return unavailable
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return unavailable
    os.environ['RELAY_GPU_ACTIVE'] = '1'
    return dict(gpu_access=True, gpu_reason='ready', gpu_count=count, gpu_name=name,
                gpu_memory_mib=memory, gpu_free_mib=free)


def check_execpolicy(rules, argv):
    """Evaluate one reviewed .rules snapshot. The command tokens are data only."""
    check_argv(argv)
    if not isinstance(rules, str) or not rules.strip() or '\x00' in rules or len(rules.encode()) > 32768:
        raise ValueError('invalid policy request')
    with tempfile.TemporaryDirectory(prefix='relay-policy-') as home, tempfile.TemporaryFile() as output:
        folder = pathlib.Path(home)
        policy = folder / 'reviewed.rules'
        policy.write_bytes(rules.encode())
        scratch = folder / 'scratch'
        scratch.mkdir(mode=0o700)
        env = dict(HOME=home, CODEX_HOME=home, TMPDIR=str(scratch), TMP=str(scratch), TEMP=str(scratch),
                   PATH='/usr/local/bin:/usr/bin:/bin', LC_ALL='C', RUST_LOG='error')
        # Use the immutable image executable and a clean working directory.
        # Never resolve command names or rule paths in the task's writable copy.
        subprocess.run([CODEX, 'execpolicy', 'check', '--rules', str(policy), '--', *argv],
                       env=env, cwd=scratch, stdin=subprocess.DEVNULL, stdout=output,
                       stderr=subprocess.DEVNULL, timeout=8, check=True)
        if output.tell() > 262144:
            raise ValueError('policy output too large')
        output.seek(0)
        result = json.load(output)
    # All four outcomes have exit status 0 in Codex CLI 0.177.4.
    if isinstance(result, dict) and isinstance(result.get('matchedRules'), list):
        if not result['matchedRules'] and 'decision' not in result:
            return dict(decision='prompt', matched=False)
        if result['matchedRules'] and result.get('decision') in ('allow', 'prompt', 'forbidden'):
            return dict(decision=result['decision'], matched=True)
    raise ValueError('unexpected policy result')


def clean_mounts():
    if any(os.path.exists(p) for p in ['/mnt/c','/run/WSL','/run/docker.sock','/root/.codex','/etc/resolv.conf']):
        return False
    try:
        with os.scandir('/home') as folders:
            return not any(f.is_dir(follow_symlinks=False) or f.is_symlink() for f in folders)
    except FileNotFoundError:
        return True
    except OSError:
        return False


def control_check():
    import socket, pty
    with socket.socket() as local:
        local.bind(('127.0.0.1', 0))
    master, slave = pty.openpty()
    os.close(master)
    os.close(slave)
    return True


terminal = candidate = None
_next_stats = 0.0
_prior_stats = None


def resource_sample(force=False):
    # Only read this unit's four read-only cgroup counters. If the WSL
    # distribution lacks cgroup v2, label the namespace RSS approximation.
    global _next_stats, _prior_stats
    now = time.monotonic()
    if not force and now < _next_stats:
        return None
    _next_stats = now + 2
    base = pathlib.Path('/run/relay-stats')
    def counter(file, name):
        return int(dict(line.split() for line in (base / file).read_text().splitlines())[name])
    try:
        memory = int((base / 'memory.current').read_text())
        limit = int((base / 'memory.max').read_text())
        cpu = counter('cpu.stat', 'usage_usec')
        kills = counter('memory.events', 'oom_kill')
        source = 'cgroup'
    except (OSError, KeyError, ValueError):
        # A local harness has no isolated /proc. Never inspect unrelated
        # processes there. In bwrap only descendants of PID 1 are visible.
        if os.getpid() not in (1, 2) or 'RELAY_MEMORY_GIB' not in os.environ:
            return None
        memory = cpu = 0
        limit = int(os.environ['RELAY_MEMORY_GIB']) * 1024**3
        source = 'namespace_rss'
        kills = None
        for pid in os.listdir('/proc'):
            if not pid.isdigit():
                continue
            try:
                stat_fields = pathlib.Path('/proc', pid, 'stat').read_text().rsplit(')', 1)[1].split()
                memory += max(0, int(stat_fields[21])) * os.sysconf('SC_PAGE_SIZE')
                cpu += (int(stat_fields[11]) + int(stat_fields[12])) * 1000000 // os.sysconf('SC_CLK_TCK')
            except (OSError, ValueError, IndexError):
                continue
    percent = None
    if _prior_stats is not None:
        prior, ticks = _prior_stats
        if now > prior and cpu >= ticks:
            percent = round((cpu - ticks) / ((now - prior)*10000), 1)
    _prior_stats = (now, cpu)
    free = total = None
    try:
        disk = os.statvfs(root)
        free, total = disk.f_bavail*disk.f_frsize, disk.f_blocks*disk.f_frsize
    except OSError:
        pass
    return dict(at=int(time.time()*1000), source=source, cpu_usec=cpu, cpu_percent=percent,
                memory_bytes=memory, memory_limit=limit, oom_kills=kills,
                disk_free_bytes=free, disk_total_bytes=total)


def dispatch(q):
    op=q['op']
    global terminal, candidate
    if op in ('open', 'prepare'):
        import runpy
        if candidate or (op == 'open') != (terminal is None):
            raise ValueError('unexpected launch')
        if op == 'prepare' and not q.get('tool_reload') and bool(getattr(terminal, 'gate', None)) != q.get('structured', False):
            raise ValueError('unexpected change of command policy')
        client = runpy.run_path('/tmp/client.py')['Terminal'](q)
        if op == 'open':
            terminal = client
        else:
            candidate = client
        return dict(opened=True)
    if op == 'probe':
        return candidate.poll(q)
    if op == 'halt':
        discard_sync()
        if terminal:
            terminal.halt()
            terminal = None
        if candidate:
            candidate.close()
            candidate = None
        return dict(halted=True)
    if op == 'discard':
        if candidate:
            candidate.close()
            candidate = None
        return dict(discarded=True)
    if op == 'switch':
        if not candidate or not candidate.ready or candidate.closed or candidate.server.disconnected.is_set():
            raise ValueError('client not ready')
        terminal.close()
        terminal, candidate = candidate, None
        return dict(switched=True)
    if op=='poll':
        answer = terminal.poll(q)
        sample = resource_sample()
        if sample:
            answer['resources'] = sample
        return answer
    if op=='info':
        abi = landlock_abi()
        tools='codex codex-code-mode-host python3 pip pip3 npm cargo go pytest gcc g++ cmake make git rg patch tar zip unzip node rustc java blender ffmpeg convert pdftotext libreoffice tesseract copt_cmd'.split()
        registry=pathlib.Path('/etc/relay-components.json')
        components=json.loads(registry.read_text()) if registry.is_file() else {}
        for entry in components.values():tools.extend(entry['commands'])
        probe = run('true', 8)
        isolated = probe.get('isolated') and probe['code']==0
        installed = pathlib.Path('/etc/relay-packages').read_text().split()
        image_data = pathlib.Path('/etc/relay-image.json')
        if image_data.is_file():
            desc = json.loads(image_data.read_text())
            installed = sorted(set(installed + desc.get('packages', []) + desc.get('wheels', []) + desc.get('pypi', [])))
        return dict(workspace_cli=bool(isolated and WORKSPACE_CLI),
                    venv_ready='python3-venv' in installed and pathlib.Path('/etc/ssl/certs/ca-certificates.crt').is_file(),
                    packages_enabled=bool(isolated and registry_service), packages_reason=PACKAGE_REASON,
                    components=components,command_isolation=isolated,native_exec=1 if isolated else 0,parallel_steps=1,
                    memory_gib=int(os.environ.get('RELAY_MEMORY_GIB', '2')),
                    cpu_percent=int(os.environ.get('RELAY_CPU_PERCENT', '200')),
                    disk_mib=int(os.environ.get('RELAY_DISK_MIB', '0')),
                    image=os.environ.get('RELAY_IMAGE_NAME', 'default'),
                    image_revision=os.environ.get('RELAY_IMAGE_REVISION'),
                    disk_mode=os.environ.get('RELAY_DISK_MODE'),
                    resources=resource_sample(True), **gpu_info(isolated),
                    loopback_requested=PRIVATE_LOOPBACK,loopback=PRIVATE_LOOPBACK and isolated,
                    structured_commands=1,sync_delta=1,sync_ranges=1,landlock_abi=abi if abi>0 else None,
                    **({'sync_sparse': 1} if zlib is not None else {}),
                    control_check=control_check() if q.get('check_pty') else None,available=[x for x in tools if shutil.which(x)], packages=installed,
                    loopback_only=[name for _, name in socket.if_nameindex()]==['lo'],
                    clean=clean_mounts())
    if op=='exec':
        if getattr(terminal, 'gate', None):
            raise ValueError('use the reviewed command channel')
        return run(q['command'],max(0,int(q['seconds'])),cwd=q.get('cwd'))
    if op=='execpolicy':
        gate = getattr(terminal, 'gate', None)
        if gate and gate.pending:
            return gate.review(q, check_execpolicy)
        if set(q) != {'op', 'rules', 'argv'}:
            raise ValueError('invalid policy request')
        return check_execpolicy(q['rules'], q['argv'])
    if op=='put_block':
        return put_block(q)
    if op in ('sync_put', 'sync_block'):
        return sync_copy(q)
    if op=='sync_delta':
        return sync_delta(q)
    if op=='digest':
        try:
            return {'sha256':copy_digest(q['name'],q['size'])}
        except (ValueError, OSError):
            return {'unavailable':True}
    if op=='put':
        write_copy(q['name'], base64.b64decode(q['data'],validate=True))
        remember_staged(q)
        return {'ok':True}
    if op=='get':
        try:
            return {'data':base64.b64encode(read_copy(q['name'], 33554432)).decode()}
        except (ValueError, OSError):
            return {'unavailable':True}
    if op=='read_page':
        text, meta=read_page(q)
        return dict(text=text, **meta)
    if op=='edit':
        return edit_copy(q['path'], q['old_text'], q['new_text'])
    if op=='list':
        checkpoint = q.get('checkpoint_id') if q.get('expanded') and not q.get('path') else None
        return list_copy(q.get('path'), 22500 if q.get('expanded') else 2500, checkpoint)
    raise ValueError()


def list_copy(path=None, maximum=2500, checkpoint=None):
    with directory(path) as base:
        files=[]
        unchanged=[]
        markers={'unchanged':unchanged} if checkpoint else {}
        omitted=0
        cache={'__pycache__', 'node_modules', '.pytest_cache', '.git', '.cache', '.venv', '.relay-home'}
        def record_error(_):
            nonlocal omitted
            omitted+=1
        # Prune dependency and build caches before the inventory limit.
        for folder, dirs, names, fd in os.fwalk('.' if base is not None else root, dir_fd=base,
                                               follow_symlinks=False, onerror=record_error):
            relative_dir = pathlib.Path(path) / folder if base is not None else pathlib.Path(folder).relative_to(root)
            dirs[:]=sorted(name for name in dirs if name not in cache)
            for name in list(dirs):
                try:
                    copy_parts(str(relative_dir / name), directory=True)
                    if stat.S_ISDIR(os.stat(name,dir_fd=fd,follow_symlinks=False).st_mode):
                        continue
                except (ValueError, OSError):
                    pass
                dirs.remove(name)
                omitted+=1
            for name in sorted(names):
                try:
                    entry=os.stat(name,dir_fd=fd,follow_symlinks=False)
                    regular(entry)
                    relative='/'.join(copy_parts(str(relative_dir / name)))
                    if checkpoint and staged_files.get(relative) == (checkpoint, staged_identity(entry)):
                        unchanged.append(len(files))
                    files.append([relative,entry.st_size])
                except (ValueError,OSError):
                    omitted+=1
                if len(files)>=maximum:
                    return {'files':files,'omitted':omitted+1,**markers}
        return {'files':files,'omitted':omitted,**markers}


def journal_line(event):
    return (json.dumps(event, ensure_ascii=False) + '\n').encode()


def record(event_id, event):
    report = '/tmp/relay-events-' + uuid.UUID(event_id).hex + '.jsonl'
    fd = os.open(report, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        data = journal_line(event)
        limit = 204799 if event.get('tool') == 'command_policy' else 63999
        size = os.fstat(fd).st_size
        if len(data)>limit or size+len(data)>15728640:
            if event.get('tool') not in ('command_policy','tool_permit','box_catalog'):
                brief = {key:value for key,value in event.items() if key not in ('stdout','command')}
                data = (json.dumps(dict(brief,truncated=True), separators=(',',':'))+'\n').encode()
        if size+len(data)>16777216 or len(data)>limit or os.write(fd, data)!=len(data):
            raise ValueError('tool journal full')
    finally:
        os.close(fd)


def request_command(channel, event_id, execution_id, args):
    event = dict(tool='command_policy', state='requested', execution_id=execution_id, **args)
    return authorize(channel, event_id, event)


def authorize(channel, event_id, event, *, native=False):
    step = event.get('tool') == 'tool_permit' and event.get('method') == 'relay_step'
    # Escaping the JSON request again in the journal can increase its size.
    # Do this check before connecting so a rejected step leaves no orphan socket.
    if step and len(journal_line(event)) > 63999:
        raise ValueError('step request too large')
    raw = json.dumps(event, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
        peer.settimeout(5)
        peer.connect(channel)
        peer.sendall(hashlib.sha256(raw).digest())
        record(event_id, event)
        # A stopped CLI, cancelled call or closed bridge never implies consent.
        # There is deliberately no timeout that grants permission.
        watch = select.poll()
        watch.register(peer, select.POLLIN)
        # Native stdin belongs to the command. EOF is normal for non-PTY
        # unified_exec calls and does not indicate a lost approval channel.
        if not native:
            watch.register(sys.stdin, select.POLLHUP | select.POLLERR)
        # The owner enforces the task-specific limit. This final bound also
        # closes a request if the PTY owner unexpectedly stops polling.
        ready = dict(watch.poll(3650000 if event['tool']=='command_policy' else 30000))
        if not ready:
            raise TimeoutError('approval')
        if (not native and sys.stdin.fileno() in ready) or peer.fileno() not in ready:
            return False
        reply=peer.recv(120002 if step else 2)
        if reply==b'B':
            raise BlockingIOError('busy')
        if reply==b'T':
            raise TimeoutError('approval')
        if step:
            if not reply.startswith(b'S') or not 1 < len(reply) <= 120001:
                raise PermissionError()
            return reply[1:].decode('utf-8')
        return reply == b'1'


def mcp(access, event_id, channel=None, tool_socket=None, *, dynamic_steps=False, agent_permits=False):
    structured = bool(channel)
    if structured and (access != 'exec' or not channel):
        raise ValueError('invalid command mode')
    if agent_permits and not tool_socket:
        raise ValueError('agent calls require a permit channel')
    if dynamic_steps and (access != 'exec' or structured or not tool_socket):
        raise ValueError('dynamic steps require a gated execution copy')
    fields={'list_files':{'path':'string'}, 'view_image':{'path':'string'},
            'read_file':{'path':'string','start_line':'integer','end_line':'integer','start_column':'integer','page_version':'string'}}
    required={'list_files':[], 'read_file':['path'], 'run':['argv' if structured else 'command']}
    if access in ('write','exec'):
        fields['write_file']={'path':'string','text':'string'}
        fields['edit_file']={'path':'string','old_text':'string','new_text':'string'}
        fields['apply_patch']={'patch':'string'}
    if access=='exec':
        fields['run']={'argv':'array'} if structured else {'command':'string'}
        fields['run'].update(seconds='integer',timeout='integer',cwd='string')
    if dynamic_steps:
        fields['relay_step']={'request':'string'}
    description = {
        'relay_step':'Internal Relay argument validation. Does not execute tools.',
        'run': ('Request approval to run an executable. Supply literal argv including the program name. '
                'No shell interpretation. ' if structured else 'Run a Linux command inside the isolated copy. ') +
               'cwd is relative to /work. Set either seconds or timeout in seconds, default 0 (no limit).',
        'read_file':'Read UTF-8 text. Optional 1-based start_line, end_line inclusive, start_column. When truncated, pass resume unchanged as the next arguments. Restart on page_changed. Legacy next contains only coordinates.',
        'view_image':'Preview a PNG, JPEG, WebP or GIF inside /work. Returns the first frame as an MCP image, without metadata. Use image(result.content[0]) on success.',
        'write_file':'Write UTF-8 text to a relative path in this task.',
        'edit_file':'Replace exactly one occurrence of nonempty old_text with new_text in a UTF-8 file.',
        'apply_patch':'Apply a Codex *** Begin Patch block. Use paths relative to /work.',
        'list_files':'List files recursively under an optional directory path relative to /work.'
    }
    def property_schema(name, kind):
        if name == 'page_version':
            return dict(type='string', pattern='^[a-f0-9]{64}$')
        if kind == 'array':
            return dict(type='array', items={'type':'string'}, minItems=1, maxItems=256)
        if kind == 'integer':
            if name in ('seconds','timeout'):
                return dict(type='integer', minimum=0, maximum=604800)
            return dict(type='integer', minimum=1, maximum=33554433)
        return {'type':kind}
    response_lock = threading.Lock()
    active_lock = threading.Lock()
    active_ids = {}
    slots = threading.BoundedSemaphore(512)

    def emit(response):
        raw = json.dumps(response, separators=(',', ':'))
        with response_lock:
            sys.stdout.write(raw + '\n')
            sys.stdout.flush()

    def handle(req, cancelled=None):
        if not isinstance(req, dict) or 'id' not in req:
            return
        method=req.get('method')
        response={'jsonrpc':'2.0','id':req['id']}
        if method=='initialize':
            result={'protocolVersion':(req.get('params') or {}).get('protocolVersion','2025-03-26') if isinstance(req.get('params'),dict) else '2025-03-26','capabilities':{'tools':{}},'serverInfo':{'name':'box','version':'1.0'}}
        elif method=='tools/list':
            if tool_socket:
                try:
                    record(event_id, dict(tool='box_catalog', methods=list(fields)))
                except (OSError,ValueError) as exc:
                    response['error']={'code':-32603,'message':error_code(exc)}
                    emit(response)
                    return
            tools=[]
            for name, properties in fields.items():
                tool=dict(name=name,description=description[name],inputSchema=dict(type='object',
                    properties={key:property_schema(key,kind) for key,kind in properties.items()},
                    required=required.get(name,list(properties)),additionalProperties=False))
                if name in parallel_tools:
                    tool['annotations']={'readOnlyHint':True}
                if (dynamic_steps or agent_permits) and name != 'relay_step':
                    tool['inputSchema']['properties']['_relay_permit'] = dict(type='string', pattern='^[0-9a-f]{32}$')
                tools.append(tool)
            result={'tools':tools}
        elif method=='tools/call':
            event = None
            meta = None
            changed = False
            try:
                f = req['params']['name']
                a = req['params'].get('arguments', {})
                binding = {}
                if (dynamic_steps or agent_permits) and f != 'relay_step' and isinstance(a, dict) and '_relay_permit' in a:
                    a = a.copy()
                    token = a.pop('_relay_permit')
                    if not isinstance(token, str) or not re.fullmatch('[0-9a-f]{32}', token):
                        raise ValueError('invalid arguments')
                    binding['permit_id'] = token
                if f not in fields:
                    raise ValueError('missing write permission' if f in ('write_file','edit_file','apply_patch') else 'method disabled')
                if (not isinstance(a, dict) or set(a)-set(fields[f]) or
                        set(required.get(f,fields[f]))-set(a)):
                    raise ValueError('invalid arguments')
                for name, value in a.items():
                    kind = fields[f][name]
                    if type(value) is not {'string':str, 'integer':int, 'array':list}[kind]:
                        raise ValueError('invalid arguments')
                    if kind=='integer':
                        schema=property_schema(name,kind)
                        if not schema['minimum']<=value<=schema['maximum']:
                            raise ValueError('invalid arguments')
                if f=='run':
                    if 'seconds' in a and 'timeout' in a:
                        raise ValueError('invalid arguments')
                    a.setdefault('seconds',a.pop('timeout',0))
                    if not structured and (not a['command'].strip() or '\0' in a['command']):
                        raise ValueError('invalid arguments')
                if f in ('list_files','run'):
                    key='cwd' if f=='run' else 'path'
                    if key in a:
                        if a[key] in ('.','./','/work','/work/'):
                            del a[key]
                        elif not a[key]:
                            raise ValueError('invalid relative path')
                        else:
                            a[key]=a[key].removesuffix('/')
                            with directory(a[key]):
                                pass
                if f=='read_file' and a.get('start_line',1)>a.get('end_line',33554433):
                    raise ValueError('invalid range')
                execution_id = uuid.uuid4().hex
                if f == 'relay_step':
                    # The owner validates the ticket, sequence and computed
                    # arguments. A separate call must pass the execution gate.
                    reply = authorize(tool_socket, event_id, dict(tool='tool_permit', state='requested',
                                      method=f, execution_id=execution_id, request=a['request']))
                    if not isinstance(reply, str):
                        raise PermissionError()
                    response['result'] = {'content':[{'type':'text', 'text':reply}]}
                    emit(response)
                    return
                if f == 'run' and structured:
                    check_argv(a['argv'])
                    if not request_command(channel, event_id, execution_id, a):
                        response['result'] = {'isError':True,'content':[{'type':'text',
                            'text':'Command not approved. Nothing ran. You may continue without this command.'}]}
                        emit(response)
                        return
                raw = json.dumps(a, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
                digest = hashlib.sha256(raw).hexdigest()
                if tool_socket and not authorize(tool_socket, event_id,
                        dict(tool='tool_permit', state='requested', method=f, execution_id=execution_id,
                             arguments_sha256=digest, **binding)):
                    response['result'] = {'isError':True,'content':[{'type':'text',
                        'text':'Tool permission changed. Nothing ran. Continue with the currently available tools.'}]}
                    emit(response)
                    return
                start_event = dict(tool=f, execution_id=execution_id, state='started',
                                   arguments_sha256=digest)
                if f == 'run':
                    command = shlex.join(a['argv']) if structured else a['command']
                    start_event['command'] = command[:2000]
                    if a.get('cwd'):
                        start_event['cwd'] = a['cwd']
                record(event_id, start_event)
                event = start_event
                # Once a permit is granted the owner expects a matching
                # started/terminal pair, even when cancellation arrived while
                # the request was waiting for that permit.
                stop = pathlib.Path(tool_socket).parent / ('stop-' + execution_id) if f == 'run' and tool_socket else None
                if cancelled is not None and cancelled.is_set() or stop is not None and stop.exists():
                    if stop is not None:
                        stop.unlink(missing_ok=True)
                    record(event_id, dict(event, state='failed', reason='cancelled',
                                          interrupted=True, uncertain=False))
                    event = None
                    result = {'isError':True,'content':[{'type':'text',
                        'text':'Cancelled before execution. Nothing ran.'}]}
                    response['result'] = result
                    emit(response)
                    return
                start = time.monotonic_ns()
                if f == 'run':
                    r = run(a['argv'] if structured else a['command'], a['seconds'], structured=structured,
                            stop=stop, cwd=a.get('cwd'), cancelled=cancelled)
                    if r.get('interrupted'):
                        event['interrupted'] = True
                    # Bound the encoded journal row, retaining the test summary
                    # whenever the full command output fits.
                    stdout = r['stdout']
                    if len(json.dumps(stdout, ensure_ascii=False).encode()) > 45000:
                        stdout = stdout[:7000]
                    event.update(code=r['code'], timeout=r['timeout'], stdout=stdout,
                                 truncated=r['truncated'] or len(stdout) < len(r['stdout']) or len(command) > 2000)
                elif f == 'list_files':
                    listing = list_copy(a.get('path'))
                    r = listing['files'][:200]
                    event['truncated'] = bool(listing['omitted'] or len(listing['files'])>len(r))
                elif f == 'read_file':
                    r, meta = read_page(a)
                    event['truncated'] = meta['truncated']
                elif f == 'view_image':
                    r = image_preview(a['path'])
                elif f == 'edit_file':
                    r = edit_copy(a['path'],a['old_text'],a['new_text'])
                    changed = True
                elif f == 'apply_patch':
                    r = patch_copy(a['patch'])
                    changed = bool(r['changed'])
                else:
                    write_copy(a['path'],a['text'].encode())
                    changed = True
                    r = {'ok':True}
                body = json.dumps(r, ensure_ascii=False)
                record(event_id, dict(event, state='finished', result_sha256=hashlib.sha256(body.encode()).hexdigest(),
                                      duration_ms=(time.monotonic_ns() - start) // 1_000_000,
                                      truncated=event.get('truncated', False)))
                result = {'content':[r if f == 'view_image' else {'type':'text','text':body}]}
                if meta:
                    result['_meta']=meta
                    if meta['truncated'] or len(a)>1:
                        result['content'].append({'type':'text','text':json.dumps(meta, separators=(',',':'))})
                elif event.get('truncated'):
                    result['_meta']={'truncated':True}
            except Exception as exc:
                reason = 'approval_timeout' if isinstance(exc,TimeoutError) else error_code(exc)
                if event is not None:
                    try:
                        record(event_id, dict(event, state='failed', reason=reason,
                                              uncertain=f=='run' or changed or reason=='patch_incomplete'))
                    except (OSError,ValueError):
                        reason = 'journal_full_result_unknown'
                hint = {'not_found':'Check relative file names using list_files.',
                        'edit_not_found':'No change. Read the current text and provide an exact match.',
                        'edit_ambiguous':'No change. Include more surrounding context to match once.',
                        'patch_rejected':'No change. Check Codex patch syntax and read the current file for exact context.',
                        'patch_conflict':'No change. Check current file paths and contents before editing.',
                        'patch_incomplete':'Some changes were written. Check the copy before continuing.',
                        'invalid_range':'Use 1-based lines and columns within the file.',
                        'page_changed':'Discard earlier pages. Restart the original read without page_version.',
                        'approval_timeout':'Nothing ran. Continue without this command until the user approves a new one.',
                        'approval_pending':'Nothing ran. Wait for the previous request to be reviewed before sending another.',
                        'invalid_argv_32k':'Shorten the argument list to 32 KiB or less.',
                        'not_utf8_text':'Use a text copy or an approved local processor.',
                        'image_decoder_unavailable':'Update the isolated base image or install its media profile (python3-pil).',
                        'invalid_image':'Use a valid PNG, JPEG, WebP or GIF in the approved copy.',
                        'image_too_large':'Use a preview of at most 25 megapixels and 32768 pixels per side.',
                        'invalid_arguments':'Use the argument names and types in tools/list.',
                        'step_too_large':'This step did not run. Send smaller arguments. Earlier steps may have run.',
                        'journal_full_result_unknown':'Check receipts before continuing. Do not repeat this action.'}
                result = {'isError':True,'content':[{'type':'text','text':reason+'. '+hint.get(reason,'Continue with the permitted tools. Do not retry this action unchanged.')}]}
        elif method=='ping':result={}
        else:
            response['error']={'code':-32601,'message':'unsupported'}
            emit(response)
            return
        response['result']=result
        emit(response)
    # Keep stdin free for cancellation and ping while tool calls are busy.
    # Only a contiguous prefix of read-only calls may run together. A queued
    # mutation or command is a barrier even for reads arriving after it.
    parallel_tools = ('list_files','read_file','view_image','relay_step') if dynamic_steps else ()
    width = 16 if dynamic_steps else 1
    pool = ThreadPoolExecutor(max_workers=width, thread_name_prefix='relay-mcp')
    pending = {}
    idle = threading.Condition(active_lock)
    exclusive = False

    def reject_cancelled(req):
        emit({'jsonrpc':'2.0','id':req['id'],'result':{'isError':True,'content':[
            {'type':'text','text':'Cancelled before execution. Nothing ran.'}]}})

    def schedule():
        nonlocal exclusive
        while pending and not exclusive:
            running = len(active_ids) - len(pending)
            if running >= width:
                break
            key = next(iter(pending))
            req = pending[key]
            params = req.get('params')
            shared = isinstance(params,dict) and params.get('name') in parallel_tools
            if running and not shared:
                break
            exclusive = not shared
            del pending[key]
            pool.submit(dispatch, req, active_ids[key])

    def dispatch(req, cancelled):
        nonlocal exclusive
        try:
            if cancelled.is_set():
                reject_cancelled(req)
            else:
                handle(req, cancelled)
        except Exception as exc:
            emit({'jsonrpc':'2.0','id':req.get('id'),'error':{'code':-32603,'message':error_code(exc)}})
        finally:
            key = json.dumps(req.get('id'), separators=(',', ':'))
            with idle:
                active_ids.pop(key, None)
                slots.release()
                exclusive = False
                schedule()
                idle.notify_all()

    try:
        for line in sys.stdin.buffer:
            try:
                req=json.loads(line)
                if not isinstance(req,dict):
                    raise ValueError()
            except (ValueError, UnicodeError):
                emit({'jsonrpc':'2.0','id':None,'error':{'code':-32700,'message':'invalid_json'}})
                continue
            if 'id' not in req:
                if req.get('method') == 'notifications/cancelled':
                    params = req.get('params')
                    if isinstance(params, dict) and 'requestId' in params:
                        key = json.dumps(params['requestId'], separators=(',', ':'))
                        with active_lock:
                            cancelled = active_ids.get(key)
                            if cancelled is not None:
                                cancelled.set()
                            queued = pending.pop(key, None)
                            if queued is not None:
                                del active_ids[key]
                                slots.release()
                                schedule()
                        if queued is not None:
                            reject_cancelled(queued)
                continue
            if req.get('method') != 'tools/call':
                handle(req)
                continue
            key=json.dumps(req['id'], separators=(',', ':'))
            with active_lock:
                if key in active_ids:
                    error = {'code':-32600,'message':'duplicate_request_id'}
                elif not slots.acquire(blocking=False):
                    error = {'code':-32000,'message':'tool_queue_full'}
                else:
                    active_ids[key] = threading.Event()
                    pending[key] = req
                    schedule()
                    continue
            emit({'jsonrpc':'2.0','id':req['id'],'error':error})
    finally:
        with idle:
            if tool_socket or channel:
                # An owner disconnect must not launch queued work. Already
                # requested permits still need their terminal journal rows.
                for cancelled in active_ids.values():
                    cancelled.set()
                for key in pending:
                    del active_ids[key]
                    slots.release()
                pending.clear()
            else:
                # Standalone, ungated batch input is finite by design.
                idle.wait_for(lambda: not pending)
        pool.shutdown(wait=True, cancel_futures=False)

def main():
    global PRIVATE_LOOPBACK, registry_service
    if sys.argv[1:2] == ['mcp']:
        if sys.argv[-1:] == ['--private-loopback']:
            PRIVATE_LOOPBACK = True
            sys.argv.pop()
        agent_permits = sys.argv[-1:] == ['--agent-permits']
        if agent_permits:
            sys.argv.pop()
        dynamic_steps = sys.argv[-1:] == ['--dynamic-steps']
        if dynamic_steps:
            sys.argv.pop()
        if len(sys.argv) not in (4,5,6):
            raise ValueError('invalid MCP arguments')
        mcp(*sys.argv[2:], dynamic_steps=dynamic_steps, agent_permits=agent_permits)
        return
    last_id = last_reply = None
    source = sys.stdin.buffer
    def publish(line):
        print(line, flush=True)
    configure_downloads()
    if PACKAGES:
        import runpy
        if not PRIVATE_LOOPBACK or [name for _, name in socket.if_nameindex()] != ['lo']:
            raise RuntimeError('package service requires an isolated network')
        service = runpy.run_path(str(pathlib.Path(__file__).resolve().with_name('registry.py')))
        registry_service = service['Registry']()
        publish = service['emit']
        source = registry_service.lines(source)
    try:
        for line in source:
            rpc_id=None
            try:
                q=json.loads(line)
                rpc_id=q.pop('rpc_id',None)
                if rpc_id is not None and rpc_id==last_id:
                    publish(last_reply)
                    continue
                res=dispatch(q)
            except Exception as exc:
                res={'error':error_code(exc)}
            if rpc_id is not None:
                res['rpc_id']=rpc_id
            reply=json.dumps(res, separators=(',', ':'))
            if rpc_id is not None and q.get('op')=='poll':
                last_id,last_reply=rpc_id,reply
            publish(reply)
    finally:
        if registry_service:
            registry_service.close()
        discard_sync()
        for client in (candidate, terminal):
            if client:
                client.close()


if __name__ == '__main__':
    main()
