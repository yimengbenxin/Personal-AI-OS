"""Forward recovery must recheck external capacity against the work that still remains."""
from pathlib import Path

import pytest

from data_reset_fixtures import Stores, kit
import data_reset
import data_reset_delete as engine
import data_reset_manifest as journal
import data_reset_walk as walk


@pytest.mark.parametrize('point', ['before-local', 'partial-local', 'after-local'])
@pytest.mark.parametrize('refuse', [False, True])
def test_forward_retry_refreshes_capacity_for_remaining_work(tmp_path, monkeypatch, point, refuse):
    source = tmp_path / 'stores'
    source.mkdir()
    stores, command = Stores(source), kit(tmp_path / 'kit')
    real_step, real_remove = engine.step, walk.remove
    with monkeypatch.context() as fault:
        removed = []
        def remove(*args, **kwargs):
            if removed:
                raise KeyboardInterrupt
            removed.append(True)
            return real_remove(*args, **kwargs)
        def step(settings, value, name, work):
            if point == 'before-local' and name == 'local':
                raise KeyboardInterrupt
            result = real_step(settings, value, name, work)
            if point == 'after-local' and name == 'local':
                raise KeyboardInterrupt
            return result
        fault.setattr(engine, 'step', step)
        if point == 'partial-local':
            fault.setattr(walk, 'remove', remove)
        with pytest.raises(KeyboardInterrupt):
            data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    pending = journal.load(stores.settings)
    originals = {str(p): p.read_bytes() for root in [*stores.roots.values(), source / 'drive']
                 for p in Path(root).rglob('*') if p.is_file() and not p.is_symlink()}
    remaining = 0
    if 'local' not in pending['done']:
        for row in pending['plan']['files']:
            if row['action'] != 'clear':
                continue
            path = Path(pending['plan']['roots'][row['root']]) / row['path']
            remaining += int(path.is_file()) + sum(p.is_file() for p in path.rglob('*'))
    seen = []
    def capacity_check(plan, capacity):
        assert plan['preimage'] == pending['plan']['preimage']
        seen.append(sum(row['files'] for row in plan['files'] if row['action'] == 'clear'))
        assert seen[-1] == remaining, 'already-deleted names must never be credited twice'
        if refuse:
            raise ValueError('RESET_KIT_CAPACITY')
        return {'status': 'PASS', 'plan_digest': plan['preimage']}
    if refuse:
        with pytest.raises(ValueError, match='RESET_KIT_CAPACITY'):
            data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                              backup_command=command, capacity_check=capacity_check)
        assert journal.load(stores.settings)['state'] == 'deleting'
        assert all(Path(path).read_bytes() == content for path, content in originals.items())
        assert seen == [remaining]
    else:
        result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                                   backup_command=command, capacity_check=capacity_check)
        assert result['state'] == 'deleted' and seen == [remaining, remaining]
