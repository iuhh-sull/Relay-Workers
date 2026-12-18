"""Only builder-side downloads. No setup.py, pip builds or package scripts."""
import hashlib
import json
from email.parser import BytesParser
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import stat
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

# Official releases. The list is intentionally independent of task prompts,
# pip.conf, npm settings and entries under the selected project directory.
BLENDER = '5.3.1'
BLENDER_ARCHIVE = f'blender-{BLENDER}-linux-x64.tar.xz'
BLENDER_URL = 'https://download.blender.org/release/Blender5.3/'
BLENDER_SHA256 = '32949925325bb85ee4273ea4c05841aa7abad81c5549c1543409f6824bc182fe'
BLENDER_LIBS = ['libx11-6', 'libxi6', 'libxrender1', 'libxfixes3', 'libxkbcommon0', 'libsm6',
                'libgl1', 'libegl1', 'libxext6', 'libxxf86vm1', 'libxinerama1', 'libxrandr2',
                'libxkbcommon-x11-0', 'libxcursor1', 'libxss1', 'libfontconfig1',
                'libwayland-client0', 'libwayland-cursor0', 'libdbus-1-3', 'libgomp1']
# name -> version, path below files.pythonhosted.org/packages, SHA-256
WHEELS = {
    'trimesh': ('4.7.4', '89/7d/37f1b50037c1448cacf875b305a3cdfddc113073d1cfbabe1a3b78939bae',
                '47af90235f7006316c37584b43d5f6c109a5069b252d7ab2bf8e6ed7c9fd953b'),
    'networkx': ('3.4.2', 'b9/54/dd730b32ea14ea797530a4479b2ed46a6fb250f682a9cfb997e968bf0261',
                 'df5d4365b724cf81b8c6a7312509d0c22386097011ad1abe274afd5e9d3bbc5f'),
    'imageio': ('2.37.0', 'cb/bd/b394387b598ed84d8d0fa90611a90bee0adc2021820ad5729f7ced74a8e2',
                '11efa15b87bc7871b61590326b2d635439acc321cf7f8ce996f812543ce10eed'),
    'packaging': ('25.0', '20/12/38679034af332785aac8774540895e234f4d07f7545804097de4b666afd8',
                  '29572ef2b1f17581046b3a2227d5c611fb25ec70ca1ba8554b24b0e69331a484'),
    'typing_extensions': ('4.15.0', '18/67/36e9267722cc04a6b9f15c7f3441c2363321a3ea07da7ae0c0707beb2a9c',
                          'f0fa19c6845758ab08074a0cfa8b7aecb71c999ca73d62883bc25cc018c4e548'),
    'platformdirs': ('4.4.0', '40/4b/2028861e724d3bd36227adfa20d3fd24c3fc6d52032f4a93c133be5d17ce',
                     'abd01743f24e5287cd7a5db3752faf1a2d65353f38ec26d98e25a6db65958c85'),
    'attrs': ('25.4.0', '3a/2a/7cc015f5b9f5db42b7d48157e23356022889fc354a2813c15934b7cb5c0e',
              'adcf7e2a1fb3b36ac48d97835bb6d8ade15b8dcce26aba8bf1d14847b57a3373'),
}
PACKAGE = r'[a-z0-9][a-z0-9.+-]{1,127}'
SHA = r'[0-9a-f]{64}'
PYPI_NAME = r'[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?'
PYPI_VERSION = r'[0-9][a-z0-9.]{0,47}'
PYPI_SPEC = rf'({PYPI_NAME})(?:==({PYPI_VERSION}))?'
PYPI_LOCK = rf'({PYPI_NAME})==({PYPI_VERSION}) --hash=sha256:({SHA})'


class ImageError(Exception):
    """The message is an error code, never a package URL or host path."""


def checked_directory(dst):
    if dst.resolve() != dst:
        raise ImageError('path')
    dst.mkdir(parents=True, exist_ok=True)
    return dst


def sha256(file):
    if file.is_symlink() or not file.is_file() or file.stat().st_nlink != 1:
        raise ImageError('cache')
    with file.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ImageError('source')


def fetch(url, timeout=60):
    return urllib.request.build_opener(NoRedirect).open(url, timeout=timeout)


def cached(base, url, digest, max_bytes, offline, cache_name=None):
    cache = checked_directory(base/'archives')
    file = cache/(cache_name or url.rsplit('/', 1)[-1])
    if file.exists():
        if sha256(file) != digest:
            raise ImageError('checksum')
        return file
    if offline:
        raise ImageError('cache')
    if callable(url):
        url = url()
    with tempfile.TemporaryDirectory(dir=cache) as work:
        temp = Path(work)/'download'
        with fetch(url) as response, temp.open('xb') as f:
            while block := response.read(1024**2):
                if f.tell()+len(block) > max_bytes:
                    raise ImageError('checksum')
                f.write(block)
        if sha256(temp) != digest:
            raise ImageError('checksum')
        os.replace(temp, file)
    return file


def wheel_name(name):
    return f'{name}-{WHEELS[name][0]}-py3-none-any.whl'


def canonical_name(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def pypi_lookup(spec, expected=None):
    """Resolve metadata only. Build requests always include a pinned digest."""
    match = re.fullmatch(PYPI_SPEC, spec)
    if not match:
        raise ImageError('pypi')
    name, version = match.groups()
    name = canonical_name(name)
    endpoint = 'https://pypi.org/pypi/'+name+('/'+version if version else '')+'/json'
    try:
        with fetch(endpoint, timeout=12) as response:
            body = json.loads(response.read(4*1024**2))
        info = body['info']
        if (canonical_name(info['name']) != name or not re.fullmatch(PYPI_VERSION, info['version'])
                or version and version != info['version']):
            raise ImageError('pypi')
        version = info['version']
        for candidate in body['urls']:
            if candidate.get('yanked') or candidate.get('packagetype') != 'bdist_wheel':
                continue
            filename = candidate['filename']
            match = re.fullmatch(r'([A-Za-z0-9_.]+)-'+re.escape(version)+r'-(?:py2\.)?py3-none-any\.whl', filename)
            if not match or canonical_name(match[1]) != name:
                continue
            digest = candidate['digests']['sha256']
            url = candidate['url']
            if (not re.fullmatch(SHA, digest) or not re.fullmatch(
                    r'https://files\.pythonhosted\.org/packages/[a-f0-9]{2}/[a-f0-9]{2}/[a-f0-9]{60}/'
                    +re.escape(filename), url)):
                raise ImageError('source')
            if expected and digest != expected:
                raise ImageError('checksum')
            return f'{name}=={version} --hash=sha256:{digest}', url
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        raise ImageError('pypi') from None
    raise ImageError('pypi')


def install_pypi(base, dst, lock, offline):
    name, version, digest = re.fullmatch(PYPI_LOCK, lock).groups()
    source = lambda: pypi_lookup(name+'=='+version, expected=digest)[1]
    file = cached(base, source, digest, 32*1024**2, offline, 'pypi-'+digest+'.whl')
    extract_wheel(dst, file, name, version, check_identity=True)


def install_wheel(base, dst, name, offline):
    version, path, digest = WHEELS[name]
    binary = cached(base, 'https://files.pythonhosted.org/packages/'+path+'/'+wheel_name(name),
                    digest, 16*1024**2, offline)
    extract_wheel(dst, binary, name, version)


def extract_wheel(dst, binary, name, version, check_identity=False):
    # Discover Python from the image, not the WSL user's Python.
    versions = [p.name for p in (dst/'usr/lib').glob('python3.*')
                if re.fullmatch(r'python3\.\d+', p.name) and (p/'os.py').is_file()]
    if len(versions) != 1:
        raise ImageError('python')
    root = checked_directory(dst/'usr/local/lib'/versions[0]/'dist-packages')
    with zipfile.ZipFile(binary) as archive:
        total = 0
        folders = {p.filename.split('/',1)[0] for p in archive.infolist()
                   if p.filename.split('/',1)[0].endswith('.dist-info')}
        if len(folders)!=1 or len(archive.infolist())>10000:
            raise ImageError('wheel')
        metadata = folders.pop()
        if (not metadata.endswith('-'+version+'.dist-info')
                or canonical_name(metadata.split('-',1)[0]) != canonical_name(name)):
            raise ImageError('wheel')
        def headers(file):
            try:
                item = archive.getinfo(metadata+'/'+file)
            except KeyError:
                raise ImageError('wheel') from None
            if item.file_size>2*1024**2:
                raise ImageError('wheel')
            return BytesParser().parsebytes(archive.read(item), headersonly=True)
        spec = headers('WHEEL')
        if spec.get('Root-Is-Purelib') != 'true' or 'py3-none-any' not in spec.get_all('Tag',[]):
            raise ImageError('wheel')
        if check_identity:
            identity = headers('METADATA')
            if (canonical_name(identity.get('Name','')) != canonical_name(name)
                    or identity.get('Version') != version):
                raise ImageError('wheel')
        for item in archive.infolist():
            total += item.file_size
            path = PurePosixPath(item.filename)
            kind = stat.S_IFMT(item.external_attr >> 16)
            if (path.is_absolute() or '..' in path.parts or not path.parts or '\\' in item.filename
                    or path.parts[0].endswith('.data') or total > 100*1024**2
                    or kind not in (0, stat.S_IFREG, stat.S_IFDIR) or path.suffix in ('.pth','.so','.pyc')
                    or path.parts[0].split('.',1)[0] in ('sitecustomize','usercustomize')):
                raise ImageError('wheel')
            if item.is_dir():
                continue
            output = root/path
            checked_directory(output.parent)
            if output.exists() or output.is_symlink():
                raise ImageError('conflict')
            with archive.open(item) as data, output.open('xb') as f:
                shutil.copyfileobj(data, f)


def install_blender(base, dst, offline):
    binary = cached(base, BLENDER_URL+BLENDER_ARCHIVE, BLENDER_SHA256, 1024**3, offline)
    directory = checked_directory(dst/'usr/local/lib')
    folder = directory/'relay-blender'
    if folder.exists() or folder.is_symlink():
        raise ImageError('conflict')
    # Extraction under a private empty directory. Python's data filter checks
    # symlink and hardlink targets and rejects devices and special files.
    with tempfile.TemporaryDirectory(dir=directory) as work:
        if not hasattr(tarfile, 'data_filter'):
            raise ImageError('python')
        with tarfile.open(binary, 'r:xz') as archive:
            archive.extractall(work, filter='data')
        source = Path(work)/BLENDER_ARCHIVE.removesuffix('.tar.xz')
        if source.is_symlink() or not (source/'blender').is_file():
            raise ImageError('blender')
        source.rename(folder)
    checked_directory(dst/'opt')
    checked_directory(dst/'usr/local/bin')
    (dst/'opt/blender').symlink_to('../usr/local/lib/relay-blender')
    (dst/'usr/local/bin/blender').symlink_to('../lib/relay-blender/blender')


def run(args, **kw):
    return subprocess.run(args, check=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=850, **kw).stdout


def ubuntu_sources(base):
    # Keep the source policy local to this builder. Project files and task
    # parameters cannot select another mirror, keyring, PPA or APT option.
    release = {}
    for line in Path('/etc/os-release').read_text().splitlines():
        if '=' in line:
            k,v = line.split('=', 1)
            release[k] = v.strip('"')
    codename = release.get('VERSION_CODENAME','')
    if release.get('ID') != 'ubuntu' or not re.fullmatch('[a-z]+',codename):
        raise ImageError('ubuntu')
    sources = base/'relay-images.list'
    if sources.is_symlink():
        raise ImageError('path')
    lines = ['deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://'+site+
             '.ubuntu.com/ubuntu '+codename+suite+' main universe restricted multiverse\n'
             for site,suite in [('archive',''),('archive','-updates'),('security','-security')]]
    with tempfile.TemporaryDirectory(dir=base) as scratch:
        p=Path(scratch)/'sources'
        p.write_text(''.join(lines))
        os.replace(p, sources)
    return sources


def install_ubuntu(base, dst, packages, offline):
    if not packages:
        return []
    if not all(re.fullmatch(PACKAGE, p) for p in packages):
        raise ImageError('package')
    archives = checked_directory(base/'archives')
    checked_directory(archives/'partial')
    lists = checked_directory(base/'lists')
    checked_directory(lists/'partial')
    sources = ubuntu_sources(base)
    opts = ['Dir::Etc::SourceList='+str(sources), 'Dir::Etc::SourceParts=-',
            'Dir::State::lists='+str(lists), 'Dir::State::status=/dev/null',
            'Dir::Cache::archives='+str(archives), 'Dir::Cache::pkgcache=', 'Dir::Cache::srcpkgcache=',
            'Debug::NoLocking=1', 'Acquire::Retries=1', 'Acquire::https::Timeout=30',
            'Acquire::https::AllowRedirect=false', 'Acquire::Languages=none',
            'Acquire::AllowInsecureRepositories=false', 'APT::Update::Error-Mode=any',
            'APT::Get::AllowUnauthenticated=false']
    options=[arg for opt in opts for arg in ('-o',opt)]
    apt=['apt-get', *options, '--no-install-recommends','-y']
    if not offline:
        run(apt+['update'])
    # Check exact package names first. APT accepts regexes for some unknown
    # names and may treat trailing plus/minus as an action instead of a name.
    available = set(run(['apt-cache', *options, 'pkgnames']).decode().splitlines())
    if not set(packages).issubset(available):
        raise ImageError('package')
    with tempfile.TemporaryDirectory(dir=base) as empty:
        Path(empty, 'partial').mkdir()
        rows=run(apt+['-o','Dir::Cache::archives='+empty,'-o','Acquire::ForceHash=SHA256',
                      '--print-uris','install', *packages]).decode().splitlines()
    entries = []
    for line in rows:
        if not line.startswith("'"):
            continue
        url, name, size, check = shlex.split(line)
        if (not re.fullmatch(r'https://(?:archive|security)\.ubuntu\.com/ubuntu/[^ \n]+', url)
                or not re.fullmatch(r'[A-Za-z0-9_.~:+%+-]+\.deb',name)
                or not size.isdecimal() or not check.startswith('SHA256:')
                or not re.fullmatch(SHA,check[7:])):
            raise ImageError('source')
        entries.append((name, int(size), check[7:]))
    if not entries:
        raise ImageError('package')
    if not offline:
        run(apt+['--download-only','install', *packages])
    for name, size, check in entries:
        deb = archives/name
        if not deb.exists():
            raise ImageError('cache')
        if deb.stat().st_size != size or sha256(deb)!=check:
            raise ImageError('checksum')
        run(['dpkg-deb','--extract',str(deb),str(dst)])
    return [name.removesuffix('.deb') for name,_,_ in entries]


def probe_commands(metadata):
    # All generated commands are fixed or drawn from a closed catalog.
    result=[]
    if metadata.get('pypi'):
        versions = {}
        for lock in metadata['pypi']:
            match = re.fullmatch(PYPI_LOCK, lock)
            if not match:
                raise ImageError('pypi')
            versions[match[1]] = match[2]
        result.append('python3 -IB -c '+shlex.quote(
            'import importlib.metadata as m; assert all(m.version(n)==v for n,v in '
            +repr(versions)+'.items())'))
    for pkg in metadata.get('wheels',[]):
        if pkg not in WHEELS:
            raise ImageError('wheel')
        result.append("python3 -IB -c " + shlex.quote(
            "import "+pkg+",importlib.metadata as m; assert m.version('"+pkg+"')=='"+WHEELS[pkg][0]+"'"))
    if metadata.get('blender'):
        if metadata['blender']!=BLENDER:
            raise ImageError('blender')
        check = ("import bpy,os; assert os.environ.get('SYCL_CONFIG_FILE_NAME') == '/dev/null'; "
                 "assert bpy.app.version == (5,3,1); assert bpy.ops.wm.read_factory_settings(use_empty=True)=={'FINISHED'}; "
                 "assert bpy.ops.mesh.primitive_cube_add()=={'FINISHED'}")
        result.append('SYCL_CONFIG_FILE_NAME=/dev/null /usr/local/bin/blender --background --factory-startup '
                      '--disable-autoexec --python-exit-code 1 --python-expr '+shlex.quote(check))
    return result
