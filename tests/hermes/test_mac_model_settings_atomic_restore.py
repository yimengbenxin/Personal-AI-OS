"""Filesystem-bound regression for the Mac authority config preimage and restore CAS."""
from __future__ import annotations

import errno
import importlib.util
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('paios_mac_hermes_init', ROOT / 'deploy/cloud/hermes-init.py')
assert SPEC and SPEC.loader
POLICY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(POLICY)


def prepared_config(tmp_path: Path) -> tuple[Path, bytes, bytes]:
    target = tmp_path / 'hermes-home/config.yaml'
    target.parent.mkdir()
    original = b'# owner comment\ntimezone: UTC\nowner_policy: {keep: [1, null]}\n'
    rendered = b'model:\n  default: authority-model\nmodel_settings: {revision: 8}\ntimezone: UTC\n'
    target.write_bytes(original)
    return target, original, rendered


def snapshots(target: Path) -> list[Path]:
    backups = target.parent / 'backups/config'
    return sorted(backups.glob('mac-model-settings.*')) if backups.exists() else []


def test_noop_persist_creates_no_snapshot_or_rewrite(tmp_path):
    target, original, _ = prepared_config(tmp_path)

    result = POLICY.persist_mac_config(target, original, original)

    assert result is None
    assert target.read_bytes() == original
    assert snapshots(target) == []


def test_successful_persist_and_restore_recover_exact_owner_preimage(tmp_path):
    target, original, rendered = prepared_config(tmp_path)

    saved = POLICY.persist_mac_config(target, rendered, original)

    assert saved is not None
    assert target.read_bytes() == rendered
    assert (saved / 'before.yaml').read_bytes() == original
    assert (saved / 'after.yaml').read_bytes() == rendered
    assert (saved / 'target.json').read_text() == f'"{target.resolve()}"'
    assert saved.stat().st_mode & 0o777 == 0o700
    assert all((saved / name).stat().st_mode & 0o777 == 0o600
               for name in ('before.yaml', 'after.yaml', 'target.json'))

    POLICY.restore_mac_config(target, saved)

    assert target.read_bytes() == original


def test_backup_fsync_failure_leaves_config_preimage_untouched(tmp_path, monkeypatch):
    target, original, rendered = prepared_config(tmp_path)
    real_fsync = POLICY.os.fsync
    calls = 0

    def fail_first_backup_sync(fd):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError('SYNTHETIC_BACKUP_FSYNC')
        return real_fsync(fd)

    monkeypatch.setattr(POLICY.os, 'fsync', fail_first_backup_sync)
    with pytest.raises(OSError, match='SYNTHETIC_BACKUP_FSYNC'):
        POLICY.persist_mac_config(target, rendered, original)

    assert target.read_bytes() == original


@pytest.mark.parametrize('failure', ['write', 'file_fsync', 'rename', 'exdev', 'ebusy'])
def test_candidate_write_failure_never_replaces_the_original_or_falls_back(tmp_path, monkeypatch, failure):
    target, original, rendered = prepared_config(tmp_path)
    candidate_fds: set[int] = set()
    real_mkstemp = POLICY.tempfile.mkstemp
    real_fdopen = POLICY.os.fdopen
    real_fsync = POLICY.os.fsync
    real_replace = POLICY.os.replace
    fallback_calls = 0

    def track_temp(*args, **kwargs):
        fd, path = real_mkstemp(*args, **kwargs)
        if Path(kwargs['dir']).resolve() == target.parent.resolve():
            candidate_fds.add(fd)
        return fd, path

    monkeypatch.setattr(POLICY.tempfile, 'mkstemp', track_temp)
    if failure == 'write':
        def intercept_fdopen(fd, *args, **kwargs):
            stream = real_fdopen(fd, *args, **kwargs)
            if fd not in candidate_fds:
                return stream

            class FailedWriter:
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return stream.__exit__(*exc)

                def fileno(self):
                    return stream.fileno()

                def write(self, _content):
                    raise OSError('SYNTHETIC_CANDIDATE_WRITE')

            return FailedWriter()

        monkeypatch.setattr(POLICY.os, 'fdopen', intercept_fdopen)
        expected = 'SYNTHETIC_CANDIDATE_WRITE'
    elif failure == 'file_fsync':
        def fail_candidate_fsync(fd):
            if fd in candidate_fds:
                raise OSError('SYNTHETIC_CANDIDATE_FSYNC')
            return real_fsync(fd)

        monkeypatch.setattr(POLICY.os, 'fsync', fail_candidate_fsync)
        expected = 'SYNTHETIC_CANDIDATE_FSYNC'
    else:
        code = errno.EXDEV if failure == 'exdev' else errno.EBUSY

        def fail_candidate_replace(source, destination):
            if Path(destination).resolve() == target.resolve():
                raise OSError(code, f'SYNTHETIC_CANDIDATE_{failure.upper()}')
            return real_replace(source, destination)

        monkeypatch.setattr(POLICY.os, 'replace', fail_candidate_replace)
        expected = f'SYNTHETIC_CANDIDATE_{failure.upper()}'

        def forbidden_move(*_args, **_kwargs):
            nonlocal fallback_calls
            fallback_calls += 1
            raise AssertionError('cross-filesystem or busy fallback is forbidden')

        monkeypatch.setattr(POLICY.shutil, 'move', forbidden_move)

    with pytest.raises(OSError, match=expected):
        POLICY.persist_mac_config(target, rendered, original)

    assert target.read_bytes() == original
    assert fallback_calls == 0


def test_post_rename_directory_fsync_error_propagates_with_complete_candidate(tmp_path, monkeypatch):
    target, original, rendered = prepared_config(tmp_path)
    real_replace = POLICY.os.replace
    real_sync_directory = POLICY.sync_config_directory
    candidate_replaced = False

    def track_replace(source, destination):
        nonlocal candidate_replaced
        result = real_replace(source, destination)
        if Path(destination).resolve() == target.resolve():
            candidate_replaced = True
        return result

    def fail_after_candidate_sync(directory):
        if candidate_replaced and Path(directory).resolve() == target.parent.resolve():
            raise OSError('SYNTHETIC_POST_RENAME_DIRECTORY_FSYNC')
        return real_sync_directory(directory)

    monkeypatch.setattr(POLICY.os, 'replace', track_replace)
    monkeypatch.setattr(POLICY, 'sync_config_directory', fail_after_candidate_sync)
    with pytest.raises(OSError, match='SYNTHETIC_POST_RENAME_DIRECTORY_FSYNC'):
        POLICY.persist_mac_config(target, rendered, original)

    assert candidate_replaced
    assert target.read_bytes() == rendered
    saved = snapshots(target)
    assert len(saved) == 1
    assert (saved[0] / 'before.yaml').read_bytes() == original
    assert (saved[0] / 'after.yaml').read_bytes() == rendered


@pytest.mark.parametrize('change', ['newer_owner', 'newer_model_revision'])
def test_restore_refuses_to_overwrite_later_owner_or_revision_bytes(tmp_path, change):
    target, original, rendered = prepared_config(tmp_path)
    saved = POLICY.persist_mac_config(target, rendered, original)
    assert saved is not None
    later = (b'timezone: America/Los_Angeles\nowner_policy: newer\n' if change == 'newer_owner' else
             b'model:\n  default: authority-model-v9\nmodel_settings: {revision: 9}\n')
    target.write_bytes(later)

    with pytest.raises(ValueError, match='HERMES_CONFIG_CHANGED'):
        POLICY.restore_mac_config(target, saved)

    assert target.read_bytes() == later


def test_restore_refuses_a_snapshot_bound_to_another_config_path(tmp_path):
    target, original, rendered = prepared_config(tmp_path)
    other = tmp_path / 'other-hermes-home/config.yaml'
    other.parent.mkdir()
    other.write_bytes(b'other owner config\n')
    saved = POLICY.persist_mac_config(target, rendered, original)
    assert saved is not None

    with pytest.raises(ValueError, match='HERMES_CONFIG_RESTORE_TARGET_MISMATCH'):
        POLICY.restore_mac_config(other, saved)

    assert other.read_bytes() == b'other owner config\n'
