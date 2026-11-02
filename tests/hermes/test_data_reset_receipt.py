"""The receipt is a trust boundary: anything but an exact, verified account of the plan deletes nothing."""
import json
import os
from pathlib import Path

import pytest
from data_reset_fixtures import Stores, kit
import data_reset
import data_reset_backup as backup
import data_reset_manifest as journal


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def everything(stores):
    return {role: {p.relative_to(path).as_posix(): p.read_bytes() for p in Path(path).rglob('*')
                   if p.is_file() and not p.is_symlink()} for role, path in stores.roots.items()}


@pytest.mark.parametrize('mutation,code', [
    ('exit', 'RESET_BACKUP_COMMAND_FAILED'), ('no-receipt', 'RESET_BACKUP_RECEIPT_MISSING'),
    ('drop-local', 'RESET_BACKUP_RECEIPT_LOCAL'), ('extra-local', 'RESET_BACKUP_RECEIPT_LOCAL'),
    ('duplicate-local', 'RESET_BACKUP_RECEIPT_LOCAL'), ('files', 'RESET_BACKUP_RECEIPT_LOCAL'),
    ('bytes', 'RESET_BACKUP_RECEIPT_LOCAL'), ('members', 'RESET_BACKUP_RECEIPT_LOCAL'),
    ('unverified', 'RESET_BACKUP_RECEIPT_UNVERIFIED'), ('plan', 'RESET_BACKUP_RECEIPT_PLAN'),
    ('mixed', 'RESET_BACKUP_RECEIPT_MIXED'), ('cold-size', 'RESET_BACKUP_RECEIPT_COLD'),
    ('cold-pack', 'RESET_BACKUP_RECEIPT_COLD'), ('cold-missing', 'RESET_BACKUP_RECEIPT_COLD'),
    ('extra-key', 'RESET_BACKUP_RECEIPT_SCHEMA')])
def test_any_receipt_mismatch_refuses_and_deletes_nothing(stores, tmp_path, mutation, code):
    original = everything(stores)
    drive = {p: p.read_bytes() for p in (tmp_path / 'stores/drive').rglob('*') if p.is_file()}
    with pytest.raises(ValueError, match='^' + code + '$'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit', mutation))
    assert everything(stores) == original
    assert {p: p.read_bytes() for p in (tmp_path / 'stores/drive').rglob('*') if p.is_file()} == drive
    assert journal.load(stores.settings) is None and not journal.work_for(stores.settings).exists()


def test_plan_document_is_private_and_names_every_item_once(stores, tmp_path, monkeypatch):
    seen = {}
    def capture(command, receipt, log, plan):
        seen['mode'] = oct(Path(plan).stat().st_mode & 0o777)
        seen['plan'] = json.loads(Path(plan).read_text())
        raise ValueError('RESET_BACKUP_COMMAND_FAILED')
    monkeypatch.setattr(backup, 'run', capture)
    with pytest.raises(ValueError):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    plan = seen['plan']
    assert seen['mode'] == '0o600' and plan['schema'] == 'paios.rq102.backup-plan.v1' and plan['reset_id'] == 'RQ-102-N15'
    assert len({r['row'] for r in plan['local']}) == len(plan['local']) and all(Path(r['path']).is_absolute() for r in plan['local'])
    assert {'owner:central-storage/objects', 'hermes:state.db', 'errands:.'} <= {r['row'] for r in plan['local']}
    assert all(r['files'] >= 1 or r['type'] == 'directory' for r in plan['local'])
    assert [Path(m['path']).name for m in plan['mixed_originals']].count('payment.sqlite') == 1
    assert plan['cold']['mode'] == 'delete' and plan['cold']['access'] == {'directory': str(tmp_path / 'stores/drive')}
    assert len(plan['cold']['objects']) == 3 and all(o['etag'] for o in plan['cold']['objects'])
    assert 'password' not in json.dumps(plan) and 'synthetic-credential-never-print' not in json.dumps(plan)
    assert not any(r['row'].startswith(('models:', 'secrets:', 'projections:', 'packages:')) for r in plan['local'])


@pytest.mark.parametrize('mode', [0o722, 0o702])
def test_a_writable_backup_command_is_refused_before_it_runs(stores, tmp_path, mode):
    command = kit(tmp_path / 'kit'); os.chmod(command, mode)
    with pytest.raises(ValueError, match='^RESET_BACKUP_COMMAND_UNSAFE$'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert not (tmp_path / 'kit/K').exists() and journal.load(stores.settings) is None
