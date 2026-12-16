"""Run a Linux CLI and its stdio children with outbound connections disabled.

Use only for the public binary fixtures in test/clients. No system settings
are changed. The library must be present or this child will fail closed.
"""
import ctypes
import errno
import os
import sys


def block_network():
    api = ctypes.CDLL('libseccomp.so.2')
    api.seccomp_init.argtypes = [ctypes.c_uint32]
    api.seccomp_init.restype = ctypes.c_void_p
    api.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    api.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    api.seccomp_load.argtypes = [ctypes.c_void_p]
    api.seccomp_release.argtypes = [ctypes.c_void_p]
    context = api.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError('Cannot initialize offline filter')
    try:
        # STDIO and local socket pairs for child-process pipes still work.
        for syscall in (b'socket', b'connect', b'io_uring_setup'):
            number = api.seccomp_syscall_resolve_name(syscall)
            if number < 0 or api.seccomp_rule_add(context, 0x00050000 | errno.EPERM, number, 0):
                raise RuntimeError('Offline filter unavailable')
        if api.seccomp_load(context):
            raise RuntimeError('Failed to install offline filter')
    finally:
        api.seccomp_release(context)


if __name__ == '__main__':
    block_network()
    os.execv(sys.argv[1], sys.argv[1:])
