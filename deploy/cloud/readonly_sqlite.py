# AI_NATIVE_SPEC
# role: infra
# responsibility: Back up SQLite databases safely from read-only mounts without requiring sidecar file creation.
# invariants: Uses ?mode=ro&immutable=1 when no WAL/SHM/journal sidecars exist, sets PRAGMA query_only=ON, and retries locked ?mode=ro if a live source changes.
# forbidden: Do not open source databases read-write or mutate source sidecars during snapshot backup.
# entry_usage: Imported by migrate.py and snapshot utilities to copy SQLite stores safely.
"""Read SQLite snapshots without requiring sidecar creation on a read-only mount."""
from contextlib import closing
from pathlib import Path
import sqlite3

SQLITE_SIDECARS = ('-wal', '-shm', '-journal')


def sidecar_paths(path: Path) -> list[Path]:
    return [path.with_name(path.name + suffix) for suffix in SQLITE_SIDECARS]


def has_sidecars(path: Path) -> bool:
    return any(p.exists() or p.is_symlink() for p in sidecar_paths(path))


def readonly_query(path: Path) -> str:
    return '?mode=ro' if has_sidecars(path) else '?mode=ro&immutable=1'


def backup_readonly_sqlite(source_path: Path, target_path: Path, *, live: bool = False) -> None:
    source_path, target_path = Path(source_path), Path(target_path)

    def _copy(query: str) -> None:
        with closing(sqlite3.connect(source_path.as_uri() + query, uri=True)) as origin:
            origin.execute('PRAGMA query_only=ON')
            with closing(sqlite3.connect(target_path)) as copied:
                origin.backup(copied)

    query = readonly_query(source_path)
    if query == '?mode=ro' or not live:
        _copy(query)
        return

    # Immutable reads take no locks. A new writer requires a fresh, locked snapshot.
    before = source_path.stat()
    _copy(query)
    after = source_path.stat()
    if has_sidecars(source_path) or (after.st_ino, after.st_size, after.st_mtime_ns) != (
            before.st_ino, before.st_size, before.st_mtime_ns):
        target_path.unlink(missing_ok=True)
        _copy('?mode=ro')
