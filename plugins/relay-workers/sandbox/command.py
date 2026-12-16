"""Install the extra restrictions for one command inside the v2 offline image.

A fresh interpreter runs before each command. No Python callbacks after fork in
the multithreaded PTY service. The image and its private namespaces remain the
outer boundary. The shell may not read the CLI home or use the relay socket.
"""
import ctypes as c
import errno
import json
import os
import sys

# Ubuntu amd64, Linux uapi/linux/landlock.h and asm/unistd_64.h.
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
VERSION, PATH_BENEATH = 1, 1
NO_NEW_PRIVS = 38
EXEC, WRITE, READ, LIST = 1, 2, 4, 8
FS_MASK = (1 << 15) - 1  # ABI 3, includes REFER and TRUNCATE
WORK = FS_MASK & ~((1 << 6) | (1 << 9) | (1 << 10) | (1 << 11))  # only normal files, dirs and links
SCOPE_SIGNALS = 1 << 1  # ABI 6
libc = c.CDLL(None, use_errno=True)


class Ruleset(c.Structure):
    _fields_ = [('handled_access_fs', c.c_uint64), ('handled_access_net', c.c_uint64),
                ('scoped', c.c_uint64)]


class PathRule(c.Structure):
    _layout_ = 'ms'
    _pack_ = 1
    _fields_ = [('allowed_access', c.c_uint64), ('parent_fd', c.c_int32)]


def require(result):
    if result < 0:
        raise OSError(c.get_errno(), 'sandbox policy unavailable')
    return result


def restrict_files(work, scratch):
    if os.uname().machine != 'x86_64':
        raise RuntimeError('unsupported image')
    abi = require(libc.syscall(CREATE_RULESET, 0, 0, VERSION))
    if abi < 3:
        raise RuntimeError('Landlock ABI 3 required')
    rules = Ruleset(FS_MASK, 0, SCOPE_SIGNALS if abi >= 6 else 0)
    fd = require(libc.syscall(CREATE_RULESET, c.byref(rules), c.sizeof(rules) if abi >= 6 else 8, 0))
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
        for path in ('/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'):
            allow(path, READ | WRITE)
        allow(work, WORK)
        allow(scratch, WORK)
        require(libc.prctl(NO_NEW_PRIVS, 1, 0, 0, 0))
        require(libc.syscall(RESTRICT_SELF, fd, 0))
    finally:
        os.close(fd)
    return abi


def restrict_processes(lib, abi):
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
        blocked = ('socket connect bind listen accept accept4 ptrace process_vm_readv '
                   'process_vm_writev pidfd_getfd pidfd_open pidfd_send_signal '
                   'setpgid setsid unshare setns mount umount2 pivot_root chroot '
                   'bpf perf_event_open userfaultfd io_uring_setup io_uring_enter io_uring_register '
                   'open_by_handle_at keyctl request_key add_key').split()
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


def main():
    global stage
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
    stage = 'seccomp_unavailable'
    lib = c.CDLL('libseccomp.so.2')
    stage = 'landlock_unavailable'
    abi = restrict_files(os.getcwd(), os.environ['TMPDIR'])
    stage = 'seccomp_unavailable'
    restrict_processes(lib, abi)
    stage = 'command_setup_failed'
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
