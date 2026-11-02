"""Synthetic package executed by the real registration runner, inside its chroot."""
import ctypes
import errno
import json
import os
from pathlib import Path
import signal
import threading


libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
seccomp = ctypes.CDLL('libseccomp.so.2')
seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
seccomp.seccomp_arch_native.restype = ctypes.c_uint32
arch = seccomp.seccomp_arch_native()
flags_index = {0xc000003e: 0, 0xc00000b7: 0, 0x00000016: 1, 0x80000016: 1}[arch]


def syscall(name, *args):
    number = seccomp.seccomp_syscall_resolve_name(name.encode())
    assert number >= 0
    ctypes.set_errno(0)
    result = libc.syscall(number, *args)
    return result, ctypes.get_errno()


# With no CLONE_VM, a null stack preserves the fork-style calling stack.
args = [ctypes.c_ulong(0) for _ in range(5)]
args[flags_index] = ctypes.c_ulong(0x00800000 | signal.SIGCHLD)
pid, error = syscall('clone', *args)
if pid == 0:
    Path('/work/untraced-marker').write_text('untraced child')
    os._exit(0)
if pid > 0:
    assert os.waitpid(pid, 0) == (pid, 0)
untraced = {'return': -1 if pid < 0 else 'child', 'errno': error}

pid = os.fork()
if pid == 0:
    Path('/work/fork-marker').write_text('ordinary child')
    os._exit(0)
assert os.waitpid(pid, 0) == (pid, 0)
thread = threading.Thread(target=lambda: Path('/work/thread-marker').write_text('ordinary thread'))
thread.start()
thread.join()

restricted = {}
for name, args in [
    ('clone3', (ctypes.c_void_p(), ctypes.c_size_t(0))),
    ('unshare', (ctypes.c_ulong(0x10000000),)),
    ('setns', (ctypes.c_int(-1), ctypes.c_int(0))),
    ('mount', (ctypes.c_void_p(),) * 5),
    ('chroot', (ctypes.c_char_p(b'/'),)),
]:
    restricted[name] = syscall(name, *args)
    assert restricted[name] == (-1, errno.ENOSYS), (name, restricted[name])
print(json.dumps({'untraced': untraced, 'restricted': restricted}), flush=True)
