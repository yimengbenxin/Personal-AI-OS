"""2a creates no copy: complete verified cold coverage is required at the stopped-writer cut."""
from pathlib import Path

import pytest
from data_reset_fixtures import Stores, write
from data_reset_pg_fixture import pg_server, postgres
from test_data_reset_release import product, arguments
import data_reset
import data_reset_backup as backup
import data_reset_coverage as coverage
import data_reset_manifest as journal
import data_reset_walk as walk
from data_reset_inventory import inventory, keep_hashes, rows


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def no_unmapped_history(stores):
    # Native cold.sqlite and mixed originals are gaps. This constructs only the empty-local 2a edge;
    # a populated complete-cold mapping is not available in the shipped product.
    roots, planned, _, _, _ = rows(stores.settings, hashes=False)
    for row in planned:
        if row['action'] in ('clear', 'voiceprint', 'override', 'payment'):
            walk.remove(Path(roots[row['root']]) / row['path'], keep_root=row['path'] == '.')


def contents(stores):
    return {str(p): p.read_bytes() for root in stores.roots.values() for p in Path(root).rglob('*')
            if p.is_file() and not p.is_symlink()}


def forbid_copy(*args):
    pytest.fail('2a invoked the offsite copy backup command')


def test_cli_2a_accepts_no_backup_command_preserves_cold_and_restarts(product, monkeypatch, capsys):
    import json
    stores = product.stores
    no_unmapped_history(stores)
    kept = keep_hashes(inventory(stores.settings))
    remote = {p: p.read_bytes() for p in stores.cold.folder.rglob('*') if p.is_file()}
    monkeypatch.setattr(backup, 'run', forbid_copy)
    monkeypatch.setattr(stores.cold, 'delete', lambda *a: pytest.fail('2a deleted cold data'))
    from release_data_reset import command
    command(product.host, arguments(product, cold='untouched', backup_command=None))
    result = json.loads(capsys.readouterr().out)
    assert result['state'] == 'deleted' and result['backup']['mode'] == 'cold'
    assert result['backup']['complete'] is True and result['backup']['copy_created'] is False
    assert result['backup']['local']['local_files'] == 0
    assert keep_hashes(inventory(stores.settings)) == kept
    assert {p: p.read_bytes() for p in remote} == remote
    assert not (product.tmp / 'kit/K').exists() and not journal.work_for(stores.settings).exists()
    assert not (Path(stores.settings['state_dir']) / 'data-reset-backup.log').exists()
    assert {'gateway', 'hermes', 'release-watchdog'} <= product.active


def test_2a_refuses_the_actual_unmapped_local_set_without_deleting_or_copying(stores, monkeypatch):
    before = contents(stores)
    monkeypatch.setattr(backup, 'run', forbid_copy)
    with pytest.raises(ValueError, match='^RESET_COVERAGE_INCOMPLETE$'):
        data_reset.delete(stores.settings, cold=stores.cold, cold_mode='untouched')
    assert contents(stores) == before and journal.load(stores.settings) is None
    assert not journal.work_for(stores.settings).exists()


def test_2a_refuses_pg_history_even_when_the_local_set_is_empty(stores, postgres, monkeypatch):
    no_unmapped_history(stores)
    monkeypatch.setattr(backup, 'run', forbid_copy)
    monkeypatch.setattr(postgres, 'write_dump', lambda *a: pytest.fail('2a created a raw PG archive'))
    with pytest.raises(ValueError, match='^RESET_COVERAGE_INCOMPLETE$'):
        data_reset.delete(stores.settings, postgres, stores.cold, cold_mode='untouched')
    assert postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '2'
    assert journal.load(stores.settings) is None and not journal.work_for(stores.settings).exists()


def test_2a_refuses_a_cloud_change_during_verification(stores, monkeypatch):
    no_unmapped_history(stores)
    before = contents(stores)
    real = coverage.coverage
    def changed(*args, **kwargs):
        value = real(*args, **kwargs)
        assert value['complete'] is True and value['verify_hashes'] is True
        write(stores.cold.folder, 'originals/2026-10-29/late.jpg', b'new object')
        return value
    monkeypatch.setattr(coverage, 'coverage', changed)
    with pytest.raises(ValueError, match='^RESET_CUT_COLD_WRITTEN$'):
        data_reset.delete(stores.settings, cold=stores.cold, cold_mode='untouched')
    assert contents(stores) == before and journal.load(stores.settings) is None


def test_2a_resumes_forward_without_copying_or_reverifying_a_partly_deleted_cut(stores, monkeypatch):
    no_unmapped_history(stores)
    monkeypatch.setattr(backup, 'run', forbid_copy)
    with monkeypatch.context() as patch:
        patch.setattr(data_reset, 'epoch', lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
        with pytest.raises(KeyboardInterrupt):
            data_reset.delete(stores.settings, cold=stores.cold, cold_mode='untouched')
    assert journal.load(stores.settings)['state'] == 'deleting'
    with pytest.raises(ValueError, match='^RESET_COLD_MODE$'):
        data_reset.delete(stores.settings, cold=stores.cold, cold_mode='delete', backup_command='/never-run')
    monkeypatch.setattr(coverage, 'coverage', lambda *a, **k: pytest.fail('reverified a changed local cut'))
    assert data_reset.delete(stores.settings, cold=stores.cold, cold_mode='untouched')['state'] == 'deleted'
