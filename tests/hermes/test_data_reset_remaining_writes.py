"""A fenced retry reserves only writes that its durable progress has not completed."""
from pathlib import Path
from types import SimpleNamespace

import pytest

import data_reset_cut as cut
import data_reset_delete as engine
from data_reset_policy import GUARD

GIB = 1024**3


@pytest.fixture
def remaining(tmp_path, monkeypatch):
    owner, state = tmp_path / 'owner', tmp_path / 'state'
    owner.mkdir(); state.mkdir()
    settings = {'state_dir': str(state), 'roots': {'owner': str(owner)},
                'capacity': {'reserve_bytes': 0, 'reserve_inodes': 0, 'margin_bytes': 2 * GIB}}
    plan = {'roots': settings['roots'], 'files': []}
    value = {'plan': plan, 'state': 'deleting', 'cold_mode': 'delete',
             'archive': {'path': str(state / 'already-exported.jsonl')},
             'done': ['postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts'], 'mixed': {}}
    monkeypatch.setattr(cut.shutil, 'disk_usage', lambda path: SimpleNamespace(free=20 * GIB))
    return settings, value, SimpleNamespace(database_bytes=lambda: 10 * GIB)


def refresh(case):
    settings, value, postgres = case
    engine.refresh_capacity(settings, value, postgres, None)
    return value['capacity']


def test_completed_export_and_stages_fit_real_remaining_headroom(remaining):
    budget = refresh(remaining)
    assert budget['pg_database_bytes'] == 10 * GIB
    assert budget['created_bytes'] < GIB
    assert all(row['required_bytes'] < 20 * GIB for row in budget['per_filesystem'])


def test_export_is_not_recharged_before_postgres_clear(remaining):
    remaining[1]['done'] = []
    assert refresh(remaining)['created_bytes'] < GIB


@pytest.mark.parametrize('publication', ['published', 'prepared', 'renamed', 'invalid-stage', 'wrong-device'])
def test_mixed_recovery_charges_only_unbuilt_projections(remaining, publication):
    settings, value, _ = remaining
    original = Path(settings['roots']['owner']) / 'payment.sqlite'
    original.write_bytes(b'original')
    stage = original.with_name('.rq102-keep-' + original.name)
    stage.write_bytes(b'prepared')
    row = {'id': 'payment', 'root': 'owner', 'path': original.name, 'action': 'payment',
           'bytes': 2 * GIB, 'companions': [{'bytes': GIB}],
           'device': original.stat().st_dev, 'inode': original.stat().st_ino}
    value['plan']['files'] = [row]
    value['done'] = ['postgres', 'local', 'packages', 'epoch', 'cold', 'artifacts']
    value['mixed'] = {'payment': {'inode': stage.stat().st_ino}}
    if publication == 'published':
        value['mixed']['payment']['published'] = True
    elif publication == 'renamed':
        stage.replace(original)
    elif publication == 'invalid-stage':
        value['mixed']['payment']['inode'] = -1
    elif publication == 'wrong-device':
        row['device'] = -1
    if publication in ('invalid-stage', 'wrong-device'):
        with pytest.raises(ValueError, match='RESET_CUT_CAPACITY'):
            refresh(remaining)
    else:
        assert refresh(remaining)['created_bytes'] < GIB


@pytest.mark.parametrize('resource', ['bytes', 'inodes'])
def test_retry_still_requires_actual_headroom(remaining, monkeypatch, resource):
    if resource == 'bytes':
        monkeypatch.setattr(cut.shutil, 'disk_usage', lambda path: SimpleNamespace(free=GUARD))
    else:
        monkeypatch.setattr(cut.os, 'statvfs', lambda path: SimpleNamespace(f_favail=0))
    with pytest.raises(ValueError, match='RESET_CUT_CAPACITY'):
        refresh(remaining)


def test_initial_capacity_still_reserves_the_export(remaining):
    settings, value, postgres = remaining
    with pytest.raises(ValueError, match='RESET_CUT_CAPACITY'):
        cut.require_capacity(cut.capacity(settings, value['plan'], postgres))


def test_pending_package_and_epoch_writes_are_charged_until_done(remaining):
    completed = refresh(remaining)
    remaining[1]['done'].remove('packages')
    remaining[1]['done'].remove('epoch')
    pending = refresh(remaining)
    assert 70_000 < pending['created_bytes'] - completed['created_bytes'] < 80_000
    assert pending['created_inodes'] == completed['created_inodes'] + 6
