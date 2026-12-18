"""Install the extra restrictions for one command inside the v2 offline image.

A fresh interpreter runs before each command. No Python callbacks after fork in
the multithreaded PTY service. The image and its private namespaces remain the
outer boundary. The shell may not read the CLI home or use the relay socket.
"""
import ctypes as c
import errno
import hashlib
import json
import os
from pathlib import Path
import runpy
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid

# Ubuntu amd64, Linux uapi/linux/landlock.h and asm/unistd_64.h.
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
VERSION, PATH_BENEATH = 1, 1
NO_NEW_PRIVS = 38
EXEC, WRITE, READ, LIST = 1, 2, 4, 8
FS_MASK = (1 << 15) - 1  # ABI 3, includes REFER and TRUNCATE
WORK = FS_MASK & ~((1 << 6) | (1 << 9) | (1 << 10) | (1 << 11))  # only normal files, dirs and links
SCOPE_SIGNALS = 1 << 1  # ABI 6
NET_PORT, BIND_TCP, CONNECT_TCP = 2, 1, 2  # ABI 4
libc = c.CDLL(None, use_errno=True)


class Ruleset(c.Structure):
    _fields_ = [('handled_access_fs', c.c_uint64), ('handled_access_net', c.c_uint64),
                ('scoped', c.c_uint64)]


class PathRule(c.Structure):
    _layout_ = 'ms'
    _pack_ = 1
    _fields_ = [('allowed_access', c.c_uint64), ('parent_fd', c.c_int32)]


class PortRule(c.Structure):
    _fields_ = [('allowed_access', c.c_uint64), ('port', c.c_uint64)]


class Comparison(c.Structure):
    _fields_ = [('arg', c.c_uint), ('op', c.c_int), ('a', c.c_uint64), ('b', c.c_uint64)]


def require(result):
    if result < 0:
        raise OSError(c.get_errno(), 'sandbox policy unavailable')
    return result


def restrict_files(work, scratch, loopback=False, gpu=False, workspace_cli=False, packages=False):
    if os.uname().machine != 'x86_64':
        raise RuntimeError('unsupported image')
    abi = require(libc.syscall(CREATE_RULESET, 0, 0, VERSION))
    if abi < 3:
        raise RuntimeError('Landlock ABI 3 required')
    if loopback and (abi < 4 or [name for _, name in socket.if_nameindex()] != ['lo']):
        raise RuntimeError('private loopback unavailable')
    rules = Ruleset(FS_MASK, BIND_TCP | CONNECT_TCP if loopback else 0, SCOPE_SIGNALS if abi >= 6 else 0)
    size = c.sizeof(rules) if abi >= 6 else 16 if loopback else 8
    fd = require(libc.syscall(CREATE_RULESET, c.byref(rules), size, 0))
    try:
        def allow(path, mask):
            entry = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = PathRule(mask, entry)
                require(libc.syscall(ADD_RULE, fd, PATH_BENEATH, c.byref(rule), 0))
            finally:
                os.close(entry)
        for path in ('/usr', '/bin', '/lib', '/lib64', '/sbin', '/etc'):
            if os.path.isdir(path):
                allow(path, READ | EXEC | LIST)
        if workspace_cli and os.path.isdir('/opt'):
            allow('/opt', READ | EXEC | LIST)
        for path in ('/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'):
            allow(path, READ | WRITE)
        if gpu:
            # /dev is private and populated by bwrap. Only the launcher's
            # explicitly selected WSL device can be added to the rule set.
            if not Path('/dev/dxg').is_char_device():
                raise RuntimeError('GPU device unavailable')
            allow('/dev/dxg', READ | WRITE)
        allow(work, WORK)
        allow(scratch, WORK)
        if loopback:
            # The CLI owns 1024-1038. Port 1039 is the read-only package channel.
            # Test servers can bind an ephemeral port (0) or use any other
            # unprivileged port. No rule grants access to the transport.
            rule = PortRule(BIND_TCP, 0)
            ref = c.byref(rule)
            require(libc.syscall(ADD_RULE, fd, NET_PORT, ref, 0))
            if packages:
                rule.allowed_access = CONNECT_TCP
                rule.port = 1039
                require(libc.syscall(ADD_RULE, fd, NET_PORT, ref, 0))
            rule.allowed_access = BIND_TCP | CONNECT_TCP
            for port in range(1040, 65536):
                rule.port = port
                require(libc.syscall(ADD_RULE, fd, NET_PORT, ref, 0))
        require(libc.prctl(NO_NEW_PRIVS, 1, 0, 0, 0))
        require(libc.syscall(RESTRICT_SELF, fd, 0))
    finally:
        os.close(fd)
    return abi


def restrict_processes(lib, abi, loopback=False):
    """Use libseccomp's architecture-aware compiler. Fail closed on load errors."""
    lib.seccomp_init.restype = c.c_void_p
    lib.seccomp_init.argtypes = [c.c_uint32]
    lib.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
    lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    lib.seccomp_load.argtypes = [c.c_void_p]
    lib.seccomp_release.argtypes = [c.c_void_p]
    lib.seccomp_release.restype = None
    context = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError('seccomp init')
    try:
        # Local pipes and socketpair remain usable by compilers and runtimes.
        blocked = ('ptrace process_vm_readv '
                   'process_vm_writev pidfd_getfd pidfd_open pidfd_send_signal '
                   'setpgid setsid unshare setns mount umount2 pivot_root chroot '
                   'bpf perf_event_open userfaultfd io_uring_setup io_uring_enter io_uring_register '
                   'open_by_handle_at keyctl request_key add_key').split()
        if not loopback:
            blocked += 'socket connect bind listen accept accept4'.split()
        else:
            # Permit IPv4/IPv6 TCP streams only. In particular do not expose
            # the two Unix control sockets, datagrams or raw protocols.
            lib.seccomp_rule_add_array.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint, c.POINTER(Comparison)]
            nr = lib.seccomp_syscall_resolve_name(b'socket')
            if nr < 0:
                raise RuntimeError('socket filter unavailable')
            def reject(arg, op, a, b=0):
                rule = Comparison(arg, op, a, b)
                if lib.seccomp_rule_add_array(context, 0x00050000 | errno.EPERM, nr, 1, c.byref(rule)):
                    raise RuntimeError('socket filter unavailable')
            # SCMP_CMP_LT=2, EQ=4, GT=6, MASKED_EQ=7. Socket type
            # flags (CLOEXEC and NONBLOCK) are independent of its low bits.
            for index, low, high in ((0, socket.AF_INET, socket.AF_INET6), (2, 0, socket.IPPROTO_TCP)):
                reject(index, 6, high)
                if low:
                    reject(index, 2, low)
                for value in range(low + 1, high):
                    reject(index, 4, value)
            for kind in range(16):
                if kind != socket.SOCK_STREAM:
                    reject(1, 7, 15, kind)
        if abi < 6:
            blocked += 'kill tkill tgkill rt_sigqueueinfo rt_tgsigqueueinfo'.split()
        for name in blocked:
            nr = lib.seccomp_syscall_resolve_name(name.encode('ascii'))
            if nr < 0 or lib.seccomp_rule_add(context, 0x00050000 | errno.EPERM, nr, 0):
                raise RuntimeError('seccomp rule')
        if lib.seccomp_load(context):
            raise RuntimeError('seccomp load')
    finally:
        lib.seccomp_release(context)


def workspace_environment(work, workspace_cli, packages):
    """Set command-only defaults after Landlock and seccomp are active.

    The trusted CLI home and the bridge use the image PATH. Tools installed by
    the job cannot be selected by the supervisor or the render service.
    """
    if workspace_cli or packages:
        root = Path(work)
        home = root / '.relay-home'
        home.mkdir(mode=0o700, exist_ok=True)
        if home.is_symlink() or not home.is_dir():
            raise ValueError('invalid private command home')
        os.environ['HOME'] = str(home)
        os.environ['SHELL'] = '/bin/bash'
        os.environ['XDG_CACHE_HOME'] = str(home / '.cache')
        os.environ['npm_config_prefix'] = str(home / '.local')
        paths = [root / 'node_modules/.bin', home / '.local/bin',
                 home / 'python/bin', home / '.cargo/bin', home / 'go/bin']
        if workspace_cli:
            # Native runtimes can size themselves or honor user-supplied
            # thread counts. systemd still enforces the selected CPU quota.
            os.environ.pop('OPENBLAS_NUM_THREADS', None)
            os.environ.pop('OMP_NUM_THREADS', None)
            paths.extend([root / 'bin', root / 'tools/bin'])
        # Interrupted setup can leave a partial .venv. Its stale launchers
        # must not shadow working tools or disable the fallback pip target.
        # A valid venv normally links its interpreter to the read-only image.
        venv = root / '.venv'
        python = venv / 'bin/python'
        if (not venv.is_symlink() and not (venv / 'bin').is_symlink()
                and (venv / 'pyvenv.cfg').is_file() and python.is_file() and os.access(python, os.X_OK)):
            paths.insert(0, venv / 'bin')
            os.environ['VIRTUAL_ENV'] = str(venv)
        elif packages:
            # Avoid writes to the read-only distro Python (including PEP 668).
            os.environ['PIP_TARGET'] = str(home / 'python')
            os.environ['PYTHONPATH'] = str(home / 'python')
        os.environ['PATH'] = ':'.join(str(p) for p in paths) + ':' + os.environ['PATH'] + ':/usr/local/sbin:/usr/sbin:/sbin'
    if packages:
        registry = 'http://127.0.0.1:1039'
        os.environ.update(RELAY_REGISTRY_URL=registry, PIP_INDEX_URL=registry+'/pypi.org/simple/',
                          PIP_TRUSTED_HOST='127.0.0.1', PIP_DISABLE_PIP_VERSION_CHECK='1',
                          npm_config_registry=registry+'/registry.npmjs.org/', npm_config_audit='false',
                          npm_config_fund='false', npm_config_update_notifier='false',
                          GOPROXY=registry+'/proxy.golang.org',
                          CARGO_REGISTRIES_CRATES_IO_INDEX='sparse+'+registry+'/index.crates.io/')


def isolate(work):
    global stage
    stage = 'seccomp_unavailable'
    lib = c.CDLL('libseccomp.so.2')
    stage = 'landlock_unavailable'
    loopback = os.environ.pop('RELAY_PRIVATE_LOOPBACK', '') == '1'
    gpu = os.environ.pop('RELAY_GPU_ACTIVE', '') == '1'
    workspace_cli = os.environ.pop('RELAY_WORKSPACE_CLI', '') == '1'
    packages = os.environ.pop('RELAY_PACKAGES', '') == '1'
    if packages and not loopback:
        raise RuntimeError('missing private network')
    abi = restrict_files(work, os.environ['TMPDIR'], loopback, gpu, workspace_cli, packages)
    if gpu:
        os.environ['LD_LIBRARY_PATH'] = '/usr/lib/wsl/lib'
        os.environ['PATH'] += ':/usr/lib/wsl/lib'
    stage = 'seccomp_unavailable'
    restrict_processes(lib, abi, loopback)
    stage = 'command_setup_failed'
    workspace_environment(work, workspace_cli, packages)


def native_child(root, parent, command):
    """Keep the CLI's actual descriptors, including its controlling terminal."""
    global stage
    require(libc.prctl(1, signal.SIGKILL, 0, 0, 0))  # PR_SET_PDEATHSIG
    if os.getppid() != int(parent):
        raise RuntimeError('command supervisor exited')
    if os.isatty(0):
        old = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTTOU})
        try:
            os.tcsetpgrp(0, os.getpgrp())
        except OSError as exc:
            if exc.errno != errno.ENOTTY:
                raise
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old)
    isolate(root)
    stage = 'exec_failed'
    os.execve('/bin/bash', ['bash', '--noprofile', '--norc', '-c', command], os.environ)


def native(event_id, channel, root, loopback, mode, command, permit_id=None):
    """A fixed shell for Codex unified_exec. No relay-side session or I/O proxy."""
    global stage
    stage = 'invalid_native_command'
    if (mode not in ('-c', '-lc') or not command.strip() or loopback not in ('0', '1')
            or not Path(root).is_absolute() or not Path(channel).is_absolute()):
        raise ValueError('invalid native command')
    cwd = str(Path.cwd().relative_to(Path(root).resolve(strict=True)))
    args = dict(command=command, seconds=0)
    if cwd != '.':
        args['cwd'] = cwd
    raw = json.dumps(args, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    bridge = runpy.run_path(str(Path(__file__).with_name('bridge.py')))
    execution_id = uuid.uuid4().hex
    identity = dict(execution_id=execution_id, arguments_sha256=hashlib.sha256(raw).hexdigest())
    request = dict(tool='tool_permit', state='requested', method='run', **identity)
    if permit_id is not None:
        if len(permit_id) != 32 or uuid.UUID(hex=permit_id).hex != permit_id:
            raise ValueError('invalid native permit')
        request['permit_id'] = permit_id
    stage = 'native_command_not_permitted'
    if not bridge['authorize'](channel, event_id, request, native=True):
        raise PermissionError()
    event = dict(tool='run', native=True, command=command[:2000], **identity)
    if cwd != '.':
        event['cwd'] = cwd
    stop = Path(channel).parent / ('stop-' + execution_id)
    stage = 'command_setup_failed'
    interrupted = False

    def interrupt(*_):
        nonlocal interrupted
        interrupted = True

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupt)
    record = bridge['record']
    record(event_id, dict(event, state='started'))
    if interrupted or stop.exists():
        stop.unlink(missing_ok=True)
        record(event_id, dict(event, state='failed', reason='cancelled', interrupted=True, uncertain=False))
        sys.exit(130)
    start = time.monotonic_ns()
    child = None
    try:
        with tempfile.TemporaryDirectory(prefix='relay-native-') as scratch:
            env = dict(HOME=scratch, TMPDIR=scratch, TMP=scratch, TEMP=scratch,
                       PATH='/usr/local/bin:/usr/bin:/bin', LC_ALL='C', TERM='xterm-256color',
                       COLORTERM='truecolor', OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='2',
                       PYTHONDONTWRITEBYTECODE='1', PYTHONUTF8='1', GIT_CONFIG_NOSYSTEM='1',
                       SYCL_CONFIG_FILE_NAME='/dev/null', RELAY_PRIVATE_LOOPBACK=loopback)
            for flag in ('RELAY_GPU_ACTIVE', 'RELAY_WORKSPACE_CLI', 'RELAY_PACKAGES'):
                if os.environ.get(flag) == '1':
                    env[flag] = '1'
            child = subprocess.Popen(['/usr/bin/python3', '-I', '-B', __file__, '--native-child',
                                      root, str(os.getpid()), command], env=env, process_group=0)
            try:
                while not interrupted:
                    if stop.exists():
                        interrupted = True
                        break
                    try:
                        child.wait(timeout=.1)
                        break
                    except subprocess.TimeoutExpired:
                        pass
            finally:
                # The child cannot start a separate process group after seccomp.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
                stop.unlink(missing_ok=True)
    except Exception:
        record(event_id, dict(event, state='failed', uncertain=child is not None))
        raise
    code = child.returncode
    # Codex owns the output stream. Attest the exit receipt only, without
    # treating it as a complete test report or proxying terminal output.
    receipt = dict(code=code, interrupted=interrupted, timeout=False, truncated=True)
    digest = hashlib.sha256(json.dumps(receipt, sort_keys=True).encode()).hexdigest()
    record(event_id, dict(event, state='finished', result_sha256=digest, **receipt,
                          duration_ms=(time.monotonic_ns()-start)//1_000_000))
    sys.exit(code if code >= 0 else 128-code)


def main():
    global stage
    if sys.argv[1:2] == ['--native']:
        return native(*sys.argv[2:])
    if sys.argv[1:2] == ['--native-child']:
        return native_child(*sys.argv[2:])
    # The bridge supplies a clean environment, an empty private scratch
    # directory and a dedicated, close-on-exec acknowledgement pipe.
    ack = int(sys.argv[1])
    os.set_inheritable(ack, False)
    if sys.argv[2:] == ['--argv']:
        command = json.loads(sys.stdin.buffer.read())
        if (not isinstance(command, list) or not 1 <= len(command) <= 256 or
                any(not isinstance(a, str) or '\x00' in a for a in command) or not command[0].strip() or
                sum(len(a.encode()) + 1 for a in command) > 32768):
            raise ValueError('invalid arguments')
    elif len(sys.argv) == 2:
        command = sys.stdin.buffer.read().decode('utf-8')
    else:
        raise ValueError('unexpected command mode')
    isolate(os.getcwd())
    folder = os.environ.pop('RELAY_COMMAND_CWD_FD', None)
    if folder is not None:
        # The bridge opened each directory component without following links.
        # Keep the workspace as the filesystem limit, even when running below it.
        os.fchdir(int(folder))
        os.close(int(folder))
    os.write(ack, b'1')
    os.close(ack)
    stage = 'exec_failed'
    if isinstance(command, list):
        # PATH is the fixed image path supplied by the bridge. execvpe does
        # not parse shell operators, perform expansion or repair ENOEXEC.
        os.execvpe(command[0], command, os.environ)
    else:
        os.execve('/bin/bash', ['bash', '--noprofile', '--norc', '-c', command], os.environ)


if __name__ == '__main__':
    stage = 'invalid_argv_32k'
    try:
        main()
    except Exception as exc:
        code = 'ENOENT' if stage=='exec_failed' and isinstance(exc, FileNotFoundError) else stage
        print(code,file=sys.stderr)
        sys.exit(126)
