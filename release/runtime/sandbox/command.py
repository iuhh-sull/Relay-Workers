"""Install the extra restrictions for one command inside the v2 offline image.

A fresh interpreter runs before each command. No Python callbacks after fork in
the multithreaded PTY service. The image and its private namespaces remain the
outer boundary. The shell may not read the CLI home or use the relay socket.
"""
import ctypes as c
import errno
import json
import os
import socket
import sys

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


def restrict_files(work, scratch, loopback=False):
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
        for path in ('/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'):
            allow(path, READ | WRITE)
        allow(work, WORK)
        allow(scratch, WORK)
        if loopback:
            # The CLI transport owns 1024-1039 in this private network.
            # Test servers can bind an ephemeral port (0) or use any other
            # unprivileged port. No rule grants access to the transport.
            rule = PortRule(BIND_TCP, 0)
            ref = c.byref(rule)
            require(libc.syscall(ADD_RULE, fd, NET_PORT, ref, 0))
            rule.allowed_access |= CONNECT_TCP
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
    loopback = os.environ.pop('RELAY_PRIVATE_LOOPBACK', '') == '1'
    abi = restrict_files(os.getcwd(), os.environ['TMPDIR'], loopback)
    stage = 'seccomp_unavailable'
    restrict_processes(lib, abi, loopback)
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
