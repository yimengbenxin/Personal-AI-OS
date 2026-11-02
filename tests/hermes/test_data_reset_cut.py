"""The cut seal and the point of no return: any write before deletion refuses; after the receipt, only forward."""
import os
import json
from pathlib import Path
import subprocess
import sys

import pytest
from data_reset_fixtures import Stores, kit, write
import data_reset
import data_reset_backup as backup
import data_reset_cut as cut
import data_reset_delete as engine
import data_reset_manifest as journal
import data_reset_walk as walk
from data_reset_inventory import inventory, keep_hashes
from test_data_reset_release import product as release_product, arguments
import release_data_reset


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def everything(stores, drive=None):
    roots = [*stores.roots.values(), *([drive] if drive else [])]
    return {str(p): p.read_bytes() for root in roots for p in Path(root).rglob('*') if p.is_file() and not p.is_symlink()}


def delete(stores, tmp_path):
    return data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                             backup_command=kit(tmp_path / 'kit'))


def same_size(path):
    data = Path(path).read_bytes()
    Path(path).write_bytes(bytes(reversed(data)) if len(set(data)) > 1 else b'x' * len(data))


MUTATIONS = {
    'clear-file-same-size': lambda s: same_size(Path(s.roots['owner']) / 'central-storage/objects' / ('b' * 64)),
    'new-file-in-clear-row': lambda s: write(Path(s.roots['owner']), 'central-storage/objects/' + 'e' * 64, b'late'),
    'new-row-in-mixed-directory': lambda s: write(Path(s.roots['owner']), 'central-storage/late-namespace/x', b'late'),
    'keep-file': lambda s: same_size(Path(s.roots['hermes']) / 'config.yaml'),
    'pure-clear-root': lambda s: write(Path(s.roots['errands']), 'late.request', b'late'),
    'mixed-file': lambda s: os.utime(Path(s.roots['owner']) / 'central-storage/payment/payment.sqlite', ns=(1, 1)),
    'selected-backup': lambda s: write(Path(s.roots['snapshot_spool']), 'snapshot-20261028T000000Z.age', b'late'),
    'cold-object': lambda s: same_size(next((Path(s.roots['owner']).parent / 'drive').rglob('*.jpg'))),
}


@pytest.mark.parametrize('mutation', sorted(MUTATIONS))
def test_any_write_while_the_copy_runs_refuses_before_any_deletion(stores, tmp_path, monkeypatch, mutation):
    real, expected = backup.run, {}
    def copy_then_write(*args):
        receipt = real(*args)
        MUTATIONS[mutation](stores)
        expected.update(everything(stores, tmp_path / 'stores/drive'))
        return receipt
    monkeypatch.setattr(backup, 'run', copy_then_write)
    with pytest.raises(ValueError, match='^RESET_CUT_(COLD_)?WRITTEN$'):
        delete(stores, tmp_path)
    assert everything(stores, tmp_path / 'stores/drive') == expected
    assert journal.load(stores.settings) is None and not journal.work_for(stores.settings).exists()


def test_crash_while_copying_reuses_the_same_cut_only_while_nothing_changed(stores, tmp_path, monkeypatch):
    digests, real, discard = [], backup.validate, journal.discard
    monkeypatch.setattr(backup, 'validate', lambda plan, receipt: (digests.append(plan['plan_digest']), real(plan, receipt))[1])
    def killed(*args):
        raise KeyboardInterrupt
    with monkeypatch.context() as patch:
        patch.setattr(backup, 'run', killed)
        patch.setattr(journal, 'discard', lambda settings: None)  # A hard kill runs no cleanup.
        with pytest.raises(KeyboardInterrupt):
            delete(stores, tmp_path)
    first = journal.load(stores.settings)
    assert first['state'] == 'backing_up'
    assert delete(stores, tmp_path)['state'] == 'deleted'
    assert digests == [first['plan']['preimage']] * 3  # Copy acceptance, then pre- and post-delete verification.


def test_crash_while_copying_then_a_write_replans_instead_of_deleting_a_stale_cut(stores, tmp_path, monkeypatch):
    def killed(*args):
        raise KeyboardInterrupt
    with monkeypatch.context() as patch:
        patch.setattr(backup, 'run', killed)
        patch.setattr(journal, 'discard', lambda settings: None)
        with pytest.raises(KeyboardInterrupt):
            delete(stores, tmp_path)
    stale = journal.load(stores.settings)['plan']['preimage']
    write(Path(stores.roots['owner']), 'central-storage/objects/' + 'f' * 64, b'synthetic-private-history-marker')
    result = delete(stores, tmp_path)
    assert result['state'] == 'deleted' and result['plan'] != stale
    assert not (Path(stores.roots['owner']) / 'central-storage/objects').exists()


@pytest.mark.parametrize('point', ['mixed-during-build', 'mixed-after-publish', 'local-midway', 'packages', 'epoch', 'cold-midway'])
def test_interruption_after_the_receipt_only_resumes_forward(stores, tmp_path, monkeypatch, point):
    keep = keep_hashes(inventory(stores.settings))
    calls = []
    real_run = backup.run
    def backup_call(*args):
        calls.append('--verify' if args[3] == '--verify' else 'copy')
        return real_run(*args)
    monkeypatch.setattr(backup, 'run', backup_call)
    with monkeypatch.context() as patch:
        if point == 'mixed-during-build':
            patch.setattr(engine, 'mixed_state', lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
        elif point == 'mixed-after-publish':
            patch.setattr(engine, 'sync_directory', lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
        elif point == 'local-midway':
            real, seen = walk.remove, []
            def remove(path, keep_root=False):
                seen.append(path)
                if len(seen) == 3:
                    raise KeyboardInterrupt
                return real(path, keep_root)
            patch.setattr(walk, 'remove', remove)
        elif point == 'packages':
            import data_reset_packages
            patch.setattr(data_reset_packages, 'seed', lambda owner: (_ for _ in ()).throw(KeyboardInterrupt()))
        elif point == 'epoch':
            patch.setattr(data_reset, 'epoch', lambda settings: (_ for _ in ()).throw(KeyboardInterrupt()))
        else:
            real, seen = stores.cold.delete, []
            def remote(path):
                seen.append(path)
                if len(seen) == 2:
                    raise KeyboardInterrupt
                return real(path)
            patch.setattr(stores.cold, 'delete', remote)
        with pytest.raises(KeyboardInterrupt):
            delete(stores, tmp_path)
    assert journal.load(stores.settings)['state'] == 'deleting'
    result = delete(stores, tmp_path)
    assert result['state'] == 'deleted' and calls == ['copy', '--verify', '--verify', '--verify']
    assert keep_hashes(inventory(stores.settings)) == keep
    assert not list((tmp_path / 'stores/drive').rglob('*.l5pack'))


def test_capacity_refusal_writes_and_deletes_nothing(stores, tmp_path, monkeypatch):
    original = everything(stores)
    monkeypatch.setitem(stores.settings['capacity'], 'reserve_inodes', 10**15)
    with pytest.raises(ValueError, match='^RESET_CUT_CAPACITY$'):
        delete(stores, tmp_path)
    assert everything(stores) == original and journal.load(stores.settings) is None
    assert not (tmp_path / 'kit/K').exists()


@pytest.mark.parametrize('field', ['free_bytes', 'free_inodes'])
def test_capacity_loss_during_backup_refuses_before_the_delete_fence(stores, tmp_path, monkeypatch, field):
    original, real_run, real_capacity = everything(stores), backup.run, cut.capacity
    def copied(*args):
        receipt = real_run(*args)
        def capacity(*args, **kwargs):
            result = real_capacity(*args, **kwargs)
            result['per_filesystem'][0][field] = 0
            return result
        monkeypatch.setattr(cut, 'capacity', capacity)
        return receipt
    monkeypatch.setattr(backup, 'run', copied)
    with pytest.raises(ValueError, match='^RESET_CUT_CAPACITY$'):
        delete(stores, tmp_path)
    assert everything(stores) == original and journal.load(stores.settings) is None


def test_external_capacity_check_consumes_the_verified_stopped_cut_before_deletion(stores, tmp_path):
    seen = []
    def check(plan, capacity):
        value = journal.load(stores.settings)
        assert value['state'] == 'backing_up' and value['plan']['preimage'] == plan['preimage']
        assert (journal.work_for(stores.settings) / 'backup-receipt.json').is_file()
        assert (Path(stores.roots['hermes']) / 'state.db').exists()
        seen.append(plan['preimage'])
        return {'status': 'PASS', 'plan_digest': plan['preimage']}
    result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                              backup_command=kit(tmp_path / 'kit'), capacity_check=check)
    assert result['state'] == 'deleted' and seen == [result['plan']] * 2
    assert result['capacity_check'] == {'status': 'PASS', 'plan_digest': result['plan']}


@pytest.mark.parametrize('refuse', [False, True])
def test_release_command_passes_capacity_check_inside_its_writer_fence(release_product, capsys, refuse):
    seen = []
    def check(plan, capacity):
        assert not {'gateway', 'hermes', 'workshop', 'release-watchdog'} & release_product.active
        assert journal.load(release_product.stores.settings)['state'] == 'backing_up'
        seen.append(plan['preimage'])
        if refuse:
            raise ValueError('RESET_KIT_CAPACITY')
        return {'status': 'PASS', 'plan_digest': plan['preimage']}
    if refuse:
        with pytest.raises(RuntimeError, match='^RESET_KIT_CAPACITY$'):
            release_data_reset.command(release_product.host, arguments(release_product), capacity_check=check)
        assert journal.load(release_product.stores.settings) is None
        assert (Path(release_product.stores.roots['hermes']) / 'state.db').exists()
    else:
        release_data_reset.command(release_product.host, arguments(release_product), capacity_check=check)
        result = json.loads(capsys.readouterr().out)
        assert result['state'] == 'deleted' and result['capacity_check']['plan_digest'] == seen[0]
    assert seen and {'gateway', 'hermes'} <= release_product.active


@pytest.mark.parametrize('field,value', [('reserve_bytes', None), ('margin_bytes', 2 * 1024**3 - 1), ('reserve_inodes', -1)])
def test_capacity_policy_is_explicit_and_cannot_lower_the_margin(stores, field, value):
    stores.settings['capacity'][field] = value
    with pytest.raises(ValueError, match='^RESET_CAPACITY_POLICY$'):
        cut.capacity(stores.settings, inventory(stores.settings))


@pytest.mark.skipif(not sys.platform.startswith('linux') or not os.environ.get('RQ102_CROSS_DEVICE_DIR'),
                    reason='Needs the private user/mount namespace of the Linux reset run (RQ102_CROSS_DEVICE_DIR)')
@pytest.mark.parametrize('where', ['inside-a-clear-row', 'beside-the-rows'])
def test_a_nested_mount_refuses_before_any_write(stores, tmp_path, where):
    owner = Path(stores.roots['owner'])
    inner = owner / ('central-storage/objects/mounted' if where == 'inside-a-clear-row' else 'central-storage/mounted-namespace')
    inner.mkdir()
    subprocess.run(['mount', '-t', 'tmpfs', '-o', 'size=1m', 'rq102', str(inner)], check=True)
    try:
        write(inner, 'other-device', b'not classified by the policy')
        original = everything(stores)
        with pytest.raises(ValueError, match='^RESET_CROSS_FILESYSTEM$'):
            delete(stores, tmp_path)
        assert everything(stores) == original and journal.load(stores.settings) is None
    finally:
        subprocess.run(['umount', str(inner)], check=True)
