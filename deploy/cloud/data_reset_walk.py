"""Tree primitives for millions of names: one lstat per name, memory O(depth), no sorted listings.

A row's seal is an order-independent sum of per-entry digests, so two walks agree whatever order the
filesystem returns entries in, and no walk ever holds a directory listing or a per-file table.
"""
import hashlib
import os
import stat as kind

from data_reset_policy import require

MODULUS = 1 << 256


def stamp(info):
    return [info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def entries(root):
    """Yield (relative bytes, lstat) for root and each descendant; one open directory per depth level."""
    root = os.fsencode(root)
    info = os.lstat(root)
    yield b'', info
    if not kind.S_ISDIR(info.st_mode):
        return
    stack = [(b'', os.scandir(root))]
    try:
        while stack:
            prefix, iterator = stack[-1]
            entry = next(iterator, None)
            if entry is None:
                stack.pop()[1].close()
                continue
            relative = prefix + b'/' + entry.name if prefix else entry.name
            info = entry.stat(follow_symlinks=False)
            yield relative, info
            if kind.S_ISDIR(info.st_mode):
                stack.append((relative, os.scandir(entry.path)))
    finally:
        for _, iterator in stack:
            iterator.close()


def seal(path, device, keep_inodes=frozenset()):
    """Counts plus a digest over every name's path and metadata; clear rows hold files and directories only. A unix
    socket holds no content: its name is in the digest and it goes with the tree, but it is never counted as owner
    data (not in files or bytes, so not in an offsite copy, which tar skips too). FIFOs and devices still refuse."""
    files = directories = size = aliases = keep_links = 0
    total = 0
    for relative, info in entries(path):
        require(info.st_dev == device, 'RESET_CROSS_FILESYSTEM')
        if kind.S_ISDIR(info.st_mode):
            directories += 1
        elif kind.S_ISSOCK(info.st_mode):
            pass  # stale: the writers that own such sockets are stopped for the reset
        else:
            require(not kind.S_ISLNK(info.st_mode), 'RESET_SYMLINK_REFUSED')
            require(kind.S_ISREG(info.st_mode), 'RESET_SPECIAL_FILE_REFUSED')
            files += 1
            size += info.st_size
            if info.st_nlink > 1:
                aliases += 1
                keep_links += (info.st_dev, info.st_ino) in keep_inodes
        value = hashlib.sha256(relative + b'\0' + repr(stamp(info)).encode()).digest()
        total = (total + int.from_bytes(value, 'big')) % MODULUS
    digest = hashlib.sha256(f'{files}:{directories}:{size}:{total:064x}'.encode()).hexdigest()
    return {'files': files, 'directories': directories, 'bytes': size, 'aliases': aliases, 'keep_links': keep_links,
            'seal': digest}


def remove(path, keep_root=False):
    """Unlink a planned tree depth-first; returns names removed. A rescan proves each directory empty."""
    path = os.fsencode(path)
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return 0
    if not kind.S_ISDIR(info.st_mode):
        os.unlink(path)
        return 1
    removed, stack = 0, [path]
    while stack:
        current, descended, seen = stack[-1], False, 0
        with os.scandir(current) as iterator:
            for entry in iterator:
                seen += 1
                if entry.is_dir(follow_symlinks=False):
                    stack.append(entry.path)
                    descended = True
                    break
                os.unlink(entry.path)
                removed += 1
        if descended or seen:
            continue  # Rescan: the directory is gone only after a scan finds nothing left.
        stack.pop()
        if current != path or not keep_root:
            os.rmdir(current)
            removed += 1
    return removed
