"""The verified copy is re-read before deletion and after the final destructive phase."""
from pathlib import Path

import pytest

from data_reset_fixtures import Stores, kit
import data_reset
import data_reset_backup as backup
import data_reset_delete as engine
import data_reset_manifest as journal
import data_reset_cut as cut


def synthetic_stores(path):
    path.mkdir()
    stores = Stores(path)
    # These synthetic stores do not need a second policy reserve; GUARD and margin stay active.
    stores.settings['capacity']['reserve_bytes'] = 0
    return stores


def original_files(stores, source):
    return {str(path): path.read_bytes() for root in [*stores.roots.values(), source / 'drive']
            for path in Path(root).rglob('*') if path.is_file() and not path.is_symlink()}


def receipt_binding(receipt):
    return {key: value for key, value in receipt.items() if key != 'verified_at'}


@pytest.mark.parametrize('kind', ['local', 'mixed', 'cold'])
@pytest.mark.parametrize('mutation', ['missing', 'corrupt'])
def test_damage_during_the_long_capacity_check_preserves_every_original(tmp_path, kind, mutation):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    original = original_files(stores, source)
    command = kit(tmp_path / 'kit')

    def census_then_damage(plan, capacity):
        copies = tmp_path / 'kit/K'
        candidates = (copies.glob('local-*.tar') if kind == 'local' else
                      copies.glob('mixed-*') if kind == 'mixed' else (copies / 'cold').rglob('*'))
        target = next(path for path in candidates if path.is_file())
        if mutation == 'missing':
            target.unlink()
        else:
            with target.open('r+b') as stream:
                stream.write(b'broken')
        return {'status': 'PASS', 'plan_digest': plan['preimage']}

    with pytest.raises(backup.BackupIntegrityError, match='RESET_BACKUP_INTEGRITY'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                          backup_command=command, capacity_check=census_then_damage)
    assert all(Path(name).read_bytes() == data for name, data in original.items())
    assert journal.load(stores.settings) is None


def test_a_fenced_retry_reverifies_before_any_further_delete(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    command, real_step = kit(tmp_path / 'kit'), engine.step
    with monkeypatch.context() as fault:
        def interrupt(settings, value, name, work):
            if name == 'local':
                raise RuntimeError('TEST_INTERRUPTION')
            return real_step(settings, value, name, work)
        fault.setattr(engine, 'step', interrupt)
        with pytest.raises(RuntimeError, match='TEST_INTERRUPTION'):
            data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)

    pending = journal.load(stores.settings)
    assert pending['state'] == 'deleting' and pending['backup_receipt']['verified']
    before_retry = original_files(stores, source)
    target = next((tmp_path / 'kit/K').glob('local-*.tar'))
    artifact_name = target.name
    target.unlink()
    with pytest.raises(backup.BackupIntegrityError, match='RESET_BACKUP_INTEGRITY') as failure:
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    state = journal.load(stores.settings)
    assert state['state'] == 'backup_failed' and journal.fenced(state)
    assert state['backup_failure']['done'] == ['postgres', 'mixed'] and state['backup_failure']['failed'] == failure.value.failed
    assert any(row['rel'] == artifact_name for row in failure.value.failed)
    assert all(Path(name).read_bytes() == data for name, data in before_retry.items())


def test_retry_after_operation_artifact_cleanup_uses_the_durable_receipt(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    command, real_step = kit(tmp_path / 'kit'), engine.step
    completed = []
    cut_once = []

    def interrupt(settings, value, name, work):
        if name not in value['done']:
            completed.append(name)
        result = real_step(settings, value, name, work)
        if name == 'artifacts' and not cut_once:
            cut_once.append(True)
            raise RuntimeError('TEST_INTERRUPTION')
        return result

    monkeypatch.setattr(engine, 'step', interrupt)
    with pytest.raises(RuntimeError, match='TEST_INTERRUPTION'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert not journal.work_for(stores.settings).exists()
    receipt = journal.load(stores.settings)['backup_receipt']
    result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert result['state'] == 'deleted'
    assert receipt_binding(journal.load(stores.settings)['backup_receipt']) == receipt_binding(receipt)
    assert completed == ['postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts']


def test_capacity_is_read_again_after_preverification(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    real_reverify, real_capacity = backup.reverify, cut.capacity

    def exhaust_after_verify(command, settings, value):
        accepted = real_reverify(command, settings, value)

        def exhausted(*args, **kwargs):
            capacity = real_capacity(*args, **kwargs)
            capacity['per_filesystem'][0]['free_inodes'] = 0
            return capacity

        monkeypatch.setattr(cut, 'capacity', exhausted)
        return accepted

    monkeypatch.setattr(backup, 'reverify', exhaust_after_verify)
    with pytest.raises(ValueError, match='RESET_CUT_CAPACITY'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    assert journal.load(stores.settings) is None
    assert (Path(stores.roots['hermes']) / 'state.db').exists()


@pytest.mark.parametrize('field', ['destination', 'manifest_sha256', 'count', 'plan_digest'])
def test_a_new_valid_shaped_proof_cannot_substitute_another_copy(tmp_path, monkeypatch, field):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    real, seen = backup.read_receipt, []

    def replace_receipt(*args):
        receipt = real(*args)
        seen.append(True)
        if len(seen) == 2:
            receipt[field] = (receipt['count'] + 1 if field == 'count' else
                              'another-k-stage' if field == 'destination' else '0' * 64)
        return receipt

    monkeypatch.setattr(backup, 'read_receipt', replace_receipt)
    with pytest.raises(backup.BackupIntegrityError, match='RESET_BACKUP_INTEGRITY') as failure:
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    assert failure.value.failed == [{'rel': 'accepted receipt', 'problem': 'BINDING_CHANGED'}]
    assert journal.load(stores.settings) is None
    assert (Path(stores.roots['hermes']) / 'state.db').exists()


def test_pre_and_postverification_bracket_all_deletion_phases_without_a_holder(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    command, real_step, real_verify = kit(tmp_path / 'kit'), engine.step, backup.reverify
    events = []

    def reverify(*args, **kwargs):
        events.append(('reverify', len(args[2].get('done', [])), args[2]['state']))
        return real_verify(*args, **kwargs)

    def step(settings, value, name, work):
        events.append(('step', name))
        return real_step(settings, value, name, work)

    monkeypatch.setattr(backup, 'reverify', reverify)
    monkeypatch.setattr(engine, 'step', step)
    result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert result['state'] == 'deleted'
    assert events == [('reverify', 0, 'backing_up'),
                      ('step', 'postgres'), ('step', 'mixed'), ('step', 'local'), ('step', 'packages'),
                      ('step', 'epoch'), ('step', 'cold'), ('step', 'artifacts'),
                      ('reverify', 7, 'finishing')]
    assert not list((tmp_path / 'kit/K').rglob('.held'))


def test_unreachable_preverification_refuses_deletion(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    original = original_files(stores, source)
    command = kit(tmp_path / 'kit', 'verify-exit')
    real_step, steps = engine.step, []

    def track(settings, value, name, work):
        steps.append(name)
        return real_step(settings, value, name, work)

    monkeypatch.setattr(engine, 'step', track)
    with pytest.raises(ValueError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert steps == []
    assert journal.load(stores.settings) is None
    assert all(Path(name).read_bytes() == data for name, data in original.items())


def test_postverification_integrity_failure_is_fenced_and_never_reports_success(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    command, real_step, real_verify = kit(tmp_path / 'kit'), engine.step, backup.reverify
    completed, verifications = [], []
    artifact = tmp_path / 'kit/K/local-0.tar'

    def reverify(*args, **kwargs):
        verifications.append(True)
        return real_verify(*args, **kwargs)

    def corrupt_after_artifacts(settings, value, name, work):
        if name not in value['done']:
            completed.append(name)
        result = real_step(settings, value, name, work)
        if name == 'artifacts':
            with artifact.open('r+b') as stream:
                stream.write(b'broken')
        return result

    monkeypatch.setattr(backup, 'reverify', reverify)
    monkeypatch.setattr(engine, 'step', corrupt_after_artifacts)
    with pytest.raises(backup.BackupIntegrityError, match='RESET_BACKUP_INTEGRITY') as failure:
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert any(row['rel'] == 'local-0.tar' for row in failure.value.failed)
    pending = journal.load(stores.settings)
    assert pending['state'] == 'backup_failed'
    assert pending['backup_failure']['failed'] == failure.value.failed
    assert len(verifications) == 2
    assert completed == ['postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts']

    with pytest.raises(backup.BackupIntegrityError, match='RESET_BACKUP_INTEGRITY') as retry_failure:
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert retry_failure.value.failed == failure.value.failed
    assert journal.load(stores.settings)['state'] == 'backup_failed'
    assert len(verifications) == 2
    assert completed == ['postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts']


def test_every_recheck_names_the_accepted_volume_and_another_volume_is_retryable_not_damage(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    original = original_files(stores, source)
    with pytest.raises(ValueError, match='^RESET_BACKUP_RECEIPT_SCHEMA$'):  # A receipt must name its volume.
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                          backup_command=kit(tmp_path / 'kit-a', 'no-volume'))
    with pytest.raises(ValueError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete',
                          backup_command=kit(tmp_path / 'kit-b', 'wrong-volume'))
    assert journal.load(stores.settings) is None
    assert all(Path(name).read_bytes() == data for name, data in original.items())

    real, seen = backup.run, []

    def spy(command, receipt, log, *arguments):
        seen.append(arguments)
        return real(command, receipt, log, *arguments)

    monkeypatch.setattr(backup, 'run', spy)
    result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    volume = journal.load(stores.settings)['backup_receipt']['volume']
    assert result['state'] == 'deleted' and len(volume) == 32
    assert [arguments for arguments in seen if arguments[0] == '--verify'] == [('--verify', volume)] * 2


def test_a_receipt_accepted_before_the_volume_marker_asks_for_a_new_attempt(tmp_path, monkeypatch):
    """RR8-P2-05: no KeyError behind a generic code: the receipt predates the offsite copy volume marker."""
    source = tmp_path / 'stores'
    stores = synthetic_stores(source)
    command, real_step = kit(tmp_path / 'kit'), engine.step
    with monkeypatch.context() as fault:
        fault.setattr(engine, 'step', lambda s, v, name, w: (_ for _ in ()).throw(RuntimeError('stop'))
                      if name == 'local' else real_step(s, v, name, w))
        with pytest.raises(RuntimeError, match='stop'):
            data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    state = journal.load(stores.settings)
    state['backup_receipt'].pop('volume'); engine.save(stores.settings, state)
    with pytest.raises(ValueError, match='^RESET_RECEIPT_PREDATES_VOLUME$'):
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert journal.load(stores.settings)['state'] == 'deleting'
