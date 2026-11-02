"""A failed postverify stays pending and retries without repeating any destructive phase."""
from pathlib import Path

import data_reset
import data_reset_delete as engine
import data_reset_manifest as journal
from data_reset_fixtures import Stores, kit


def receipt_binding(receipt):
    return {key: value for key, value in receipt.items() if key != 'verified_at'}


def test_postverify_network_failure_keeps_the_receipt_retryable_without_deleting_again(tmp_path, monkeypatch):
    source = tmp_path / 'stores'
    source.mkdir()
    stores, command = Stores(source), kit(tmp_path / 'kit', 'postverify-exit')
    stores.settings['capacity']['reserve_bytes'] = 0
    real_step, destructive_steps = engine.step, []

    def track_destructive_steps(settings, value, name, work):
        if name not in value['done']:
            destructive_steps.append(name)
        return real_step(settings, value, name, work)

    monkeypatch.setattr(engine, 'step', track_destructive_steps)
    try:
        data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    except ValueError as error:
        assert str(error) == 'RESET_BACKUP_COMMAND_FAILED'
    else:
        raise AssertionError('postverify network failure must surface to the caller')

    pending = journal.load(stores.settings)
    receipt = pending['backup_receipt']
    completed_steps = list(destructive_steps)
    assert pending['state'] == 'finishing'
    assert completed_steps == ['postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts']

    retry = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert retry['state'] == 'deleted'
    assert receipt_binding(journal.load(stores.settings)['backup_receipt']) == receipt_binding(receipt)
    assert destructive_steps == completed_steps
    assert (Path(tmp_path / 'kit/K.verify-count')).read_text() == '3'

    repeated = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert repeated == retry
    assert destructive_steps == completed_steps
    assert (Path(tmp_path / 'kit/K.verify-count')).read_text() == '3'
