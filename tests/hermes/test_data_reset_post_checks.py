"""RR5-P1-01: the boundary is the last destructive stage. Local verification and the offsite copy final check run in
`finishing`; they decide the receipt and the alert, never the service, and a retry runs only them."""
import json
from pathlib import Path

import pytest

from data_reset_fixtures import kit
from test_data_reset_finish_notice import WRITERS, compose_gateway, last_json
from test_data_reset_release import product, arguments  # noqa: F401  (fixture)
import data_reset_delete as engine
import data_reset_manifest as journal
import release_data_reset


def test_once_the_service_ran_first_the_local_check_is_unverifiable_never_a_failure(product, monkeypatch, capsys):
    """RR8-P1-02: a transient error in the local check starts the service; its new writes are never compared."""
    delivered, _ = compose_gateway(product)
    capacity_calls = []

    def transient(*args, **kwargs):
        raise ConnectionError('DAV listing timed out')

    with monkeypatch.context() as fault:
        fault.setattr(engine, 'verify', transient)
        with pytest.raises(RuntimeError, match='^RESET_OPERATION_FAILED$'):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'finishing' and 'verification' not in state and 'writers_started_at' in state
    assert WRITERS <= product.active
    written = Path(product.stores.roots['hermes']) / 'sessions/after-start.jsonl'  # the service's new history
    written.parent.mkdir(exist_ok=True); written.write_text('new conversation')
    capsys.readouterr()

    # Retry with offsite copy unreachable: no capacity gate, no pre-delete offsite copy gate, no comparison against live data.
    unreachable = kit(product.tmp / 'kit', 'verify-exit')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        release_data_reset.command(product.host, arguments(product, backup_command=unreachable),
                                   capacity_check=lambda *a: capacity_calls.append(a))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'finishing' and capacity_calls == []
    assert state['verification']['unverifiable'] == 'WRITERS_STARTED_BEFORE_LOCAL_CHECK'
    release_data_reset.command(product.host, arguments(product), capacity_check=lambda *a: capacity_calls.append(a))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted' and capacity_calls == [] and written.exists()
    assert [row['id'].split(':')[0] for row in delivered] == ['reset-local-unverifiable']
    assert '很严重' not in delivered[0]['text'] and '无法验证' in delivered[0]['text']


def test_a_kill_without_a_start_in_between_still_gets_the_real_local_check(tmp_path, monkeypatch):
    from data_reset_fixtures import Stores
    import data_reset
    (tmp_path / 'stores').mkdir(); stores = Stores(tmp_path / 'stores')
    stores.settings['capacity']['reserve_bytes'] = 0
    command = kit(tmp_path / 'kit')
    with monkeypatch.context() as fault:
        fault.setattr(engine, 'verify', lambda *a, **k: (_ for _ in ()).throw(KeyboardInterrupt()))
        with pytest.raises(KeyboardInterrupt):
            data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert journal.load(stores.settings)['state'] == 'finishing'
    result = data_reset.delete(stores.settings, None, stores.cold, cold_mode='delete', backup_command=command)
    assert result['state'] == 'deleted' and result['verification']['keep_verified']


def test_a_journal_killed_between_the_last_stage_and_its_record_is_not_fenced(product, monkeypatch, capsys):
    compose_gateway(product)
    real_finish = engine.finish

    def killed_before_finishing_record(settings, value, postgres, cold):
        result = real_finish(settings, value, postgres, cold)
        result['state'] = 'deleting'; engine.save(settings, result)
        raise RuntimeError('killed')

    with monkeypatch.context() as fault:
        fault.setattr(engine, 'finish', killed_before_finishing_record)
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert WRITERS <= product.active and not journal.fenced(state)
    assert state['state'] == 'deleting' and len(state['done']) == 7
    release_data_reset.command(product.host, arguments(product))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted'


def test_local_verification_failure_is_the_failure_fact_with_its_own_code_and_a_serious_alert(product, monkeypatch, capsys):
    delivered, _ = compose_gateway(product)

    def kept_file_changed(*args, **kwargs):
        raise ValueError('RESET_KEEP_HASH_CHANGED')

    monkeypatch.setattr(engine, 'verify', kept_file_changed)
    for attempt in range(2):
        with pytest.raises(RuntimeError, match='^RESET_KEEP_HASH_CHANGED$'):
            release_data_reset.command(product.host, arguments(product))
        assert journal.load(product.stores.settings)['state'] == 'backup_failed' and WRITERS <= product.active
        receipt = last_json(capsys.readouterr().out)
        assert receipt['state'] == 'backup_failed' and receipt['fenced'] is False
        assert 'RESET_KEEP_HASH_CHANGED' in receipt['owner_alert'] and '很严重' in receipt['owner_alert']
    state = journal.load(product.stores.settings)
    assert state['backup_failure']['check'] == 'local' and state['backup_failure']['remaining'] == []
    assert WRITERS <= product.active and len(delivered) == 1 and delivered[0]['text'] == receipt['owner_alert']


def test_a_failing_recovery_start_never_hides_the_k_failure(product, monkeypatch, capsys):
    import release
    compose_gateway(product)
    real_step = engine.step
    artifact = Path(product.tmp / 'kit/K/local-0.tar')

    def corrupt_after_artifacts(settings, value, name, work):
        result = real_step(settings, value, name, work)
        if name == 'artifacts':
            artifact.write_bytes(b'damaged after deletion')
        return result

    monkeypatch.setattr(engine, 'step', corrupt_after_artifacts)
    monkeypatch.setattr(release.release_checks, 'native_ready', lambda *a: {'official_native_ready': False})
    with pytest.raises(RuntimeError, match=r'^RESET_BACKUP_INTEGRITY;RECOVERY_START_NATIVE_NOT_READY$'):
        release_data_reset.command(product.host, arguments(product))
    receipt = last_json(capsys.readouterr().out)
    assert receipt['error'] == 'RESET_BACKUP_INTEGRITY' and receipt['state'] == 'backup_failed'
    assert 'local-0.tar' in receipt['owner_alert']
    assert len(list((product.state / 'notices').glob('reset-backup-failed-*.json'))) == 1


def damaged(product, monkeypatch, at):
    """Damage local-0.tar on offsite copy right after stage `at`; returns a restore() for when offsite copy is good again."""
    real_step, artifact = engine.step, Path(product.tmp / 'kit/K/local-0.tar')
    saved = {}

    def step(settings, value, name, work):
        result = real_step(settings, value, name, work)
        if name == at and not saved:
            saved['bytes'] = artifact.read_bytes(); artifact.write_bytes(b'damaged')
        return result

    monkeypatch.setattr(engine, 'step', step)
    return lambda: artifact.write_bytes(saved['bytes'])


def recheck(product, **changes):
    from types import SimpleNamespace
    return SimpleNamespace(**{'action': 'recheck', 'owner_confirmed': False, 'backup_command': kit(product.tmp / 'kit'),
                              **changes})


def test_recheck_resolves_a_post_delete_k_failure_once_the_copy_reads_good(product, monkeypatch, capsys):
    delivered, _ = compose_gateway(product)
    restore = damaged(product, monkeypatch, 'artifacts')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):  # still damaged: nothing changes
        release_data_reset.command(product.host, recheck(product))
    assert journal.load(product.stores.settings)['state'] == 'backup_failed'
    restore()
    capsys.readouterr()
    release_data_reset.command(product.host, recheck(product))
    assert last_json(capsys.readouterr().out) == {'state': 'deleted', 'fenced': False, 'k_check': 'verified', 'next': None}
    assert journal.load(product.stores.settings)['state'] == 'deleted' and WRITERS <= product.active
    assert [row['id'].split(':')[0] for row in delivered] == ['reset-backup-failed', 'reset-backup-resolved']


def test_recheck_returns_to_deleting_only_with_the_owners_confirmation(product, monkeypatch, capsys):
    import data_reset_walk as walk
    compose_gateway(product)
    history = Path(product.stores.roots['hermes']) / 'state.db'
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    artifact = Path(product.tmp / 'kit/K/local-0.tar'); good = artifact.read_bytes(); artifact.write_bytes(b'damaged')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    artifact.write_bytes(good)
    capsys.readouterr()
    release_data_reset.command(product.host, recheck(product))
    assert last_json(capsys.readouterr().out)['next'] == 'recheck --owner-confirmed'
    assert journal.load(product.stores.settings)['state'] == 'backup_failed' and history.exists()
    release_data_reset.command(product.host, recheck(product, owner_confirmed=True))
    assert last_json(capsys.readouterr().out)['next'] == 'delete'
    state = journal.load(product.stores.settings)
    assert state['state'] == 'deleting' and 'backup_failure' not in state and history.exists()
    release_data_reset.command(product.host, arguments(product))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted' and not history.exists()


def new_data_under_every_clear_row(product):
    """What the service writes while it runs: a new file inside every clear directory, an append to every clear file."""
    state = journal.load(product.stores.settings)
    written = []
    for row in state['plan']['files']:
        if row['action'] != 'clear':
            continue
        path = Path(state['plan']['roots'][row['root']]) / row['path']
        if path.is_dir():
            target = path / 'written-after-keep.txt'; target.write_text('new owner data')
        elif path.is_file() and not path.is_symlink():
            target = path
            with target.open('ab') as stream:
                stream.write(b'new owner data')
        else:
            continue
        written.append(target)
    return written


def test_rr8_resume_keep_remaining_is_final_and_deletes_none_of_the_new_data(product, monkeypatch, capsys):
    """The reviewer's RR8-P0-01 probe: interrupt at local, offsite copy unreachable, keep-remaining, the service writes, offsite copy
    returns, recheck --owner-confirmed, delete. Not one of the new items may be deleted."""
    import data_reset_walk as walk
    from types import SimpleNamespace
    compose_gateway(product)
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    assert journal.load(product.stores.settings)['done'] == ['postgres', 'mixed']
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        release_data_reset.command(product.host, arguments(product, backup_command=kit(product.tmp / 'kit', 'verify-exit')))
    release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    kept = last_json(capsys.readouterr().out)
    assert WRITERS <= product.active
    written = new_data_under_every_clear_row(product)
    before = {str(path): path.read_bytes() for path in written}
    outcomes = []
    for args in (recheck(product, owner_confirmed=True), arguments(product)):  # the documented next steps
        try:
            release_data_reset.command(product.host, args)
            outcomes.append(last_json(capsys.readouterr().out).get('state'))
        except RuntimeError as error:
            outcomes.append(str(error))
    survived = [path for path in written if path.exists() and path.read_bytes() == before[str(path)]]
    print('RR8_RESUME new items written %d, survived %d, outcomes %s' % (len(written), len(survived), outcomes))
    assert len(written) == 47 and len(survived) == len(written), (len(survived), len(written), outcomes)
    assert outcomes == ['RESET_KEPT_REMAINING_FINAL'] * 2
    assert kept['state'] == 'kept_remaining' and kept['next'].startswith('start a new reset')
    assert 'writers_started_at' in journal.load(product.stores.settings)
    assert journal.load(product.stores.settings)['state'] == 'kept_remaining' and WRITERS <= product.active


def test_recheck_returns_to_deleting_only_while_no_writer_has_started_since_the_cut(product, monkeypatch, capsys):
    import data_reset_walk as walk
    compose_gateway(product)
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    artifact = Path(product.tmp / 'kit/K/local-0.tar'); good = artifact.read_bytes(); artifact.write_bytes(b'damaged')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    artifact.write_bytes(good)
    path = product.state / 'data-reset/data-reset-RQ-102-N15.json'
    clean = path.read_text()
    marked = json.loads(clean); marked['writers_started_at'] = 1.0; path.write_text(json.dumps(marked))
    capsys.readouterr()
    release_data_reset.command(product.host, recheck(product))
    assert last_json(capsys.readouterr().out)['next'].startswith('keep-remaining --owner-confirmed, then start a new')
    with pytest.raises(RuntimeError, match='^RESET_WRITERS_RAN_SINCE_CUT$'):
        release_data_reset.command(product.host, recheck(product, owner_confirmed=True))
    assert journal.load(product.stores.settings)['state'] == 'backup_failed'
    path.write_text(clean)  # The fence held since the cut: no writer start was ever recorded.
    release_data_reset.command(product.host, recheck(product, owner_confirmed=True))
    assert journal.load(product.stores.settings)['state'] == 'deleting'


def test_a_start_after_the_cut_is_recorded_before_the_writers_run_and_requeues_the_alert(product, monkeypatch):
    """RR8-P2-03: killed after the failure fact, before the alert was queued: the next start queues it."""
    compose_gateway(product)
    monkeypatch.setattr(release_data_reset, 'notify', lambda *a: None)  # the kill window: no notice at all
    restore = damaged(product, monkeypatch, 'artifacts')
    with pytest.raises(RuntimeError):
        release_data_reset.command(product.host, arguments(product))
    monkeypatch.undo()
    for name in (product.state / 'notices').glob('*.json'):
        name.unlink()
    path = product.state / 'data-reset/data-reset-RQ-102-N15.json'
    state = json.loads(path.read_text()); state.pop('writers_started_at', None); path.write_text(json.dumps(state))
    release_data_reset.guard_start(product.host)
    assert 'writers_started_at' in json.loads(path.read_text())
    assert len(list((product.state / 'notices').glob('reset-backup-failed-*.json'))) == 1


def test_recheck_never_clears_a_local_verification_failure(product, monkeypatch):
    compose_gateway(product)
    monkeypatch.setattr(engine, 'verify', lambda *a, **k: (_ for _ in ()).throw(ValueError('RESET_CLEAR_FILE_REMAINS')))
    with pytest.raises(RuntimeError, match='^RESET_CLEAR_FILE_REMAINS$'):
        release_data_reset.command(product.host, arguments(product))
    with pytest.raises(RuntimeError, match='^RESET_RECHECK_NOT_APPLICABLE$'):
        release_data_reset.command(product.host, recheck(product, owner_confirmed=True))


def test_a_deleted_keep_file_or_table_is_the_local_failure_fact_with_the_serious_alert(product, monkeypatch, capsys):
    """RR8-P1-01: a kept file that the deletion removed is never retried as 'transient'."""
    delivered, _ = compose_gateway(product)
    kept = Path(product.stores.directory) / 'acceptance/accepted-case.json'
    real_step = engine.step

    def lose_a_kept_file(settings, value, name, work):
        result = real_step(settings, value, name, work)
        if name == 'artifacts':
            kept.unlink()
        return result

    monkeypatch.setattr(engine, 'step', lose_a_kept_file)
    for attempt in range(2):
        with pytest.raises(RuntimeError, match='^RESET_KEEP_MISSING$'):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and state['backup_failure']['check'] == 'local'
    receipt = last_json(capsys.readouterr().out)
    assert 'RESET_KEEP_MISSING' in receipt['owner_alert'] and '很严重' in receipt['owner_alert']
    assert len(delivered) == 1 and WRITERS <= product.active

    class Postgres:  # the kept table is gone after the clear
        def inventory(self):
            return []

    plan = {**state['plan'], 'files': [], 'cold': [], 'postgres': [{'table': 'public.paired_devices', 'action': 'keep',
                                                                     'keep_sha256': 'a' * 64}]}
    with pytest.raises(ValueError, match='^RESET_KEEP_TABLE_MISSING$'):
        engine.verify(product.stores.settings, {**state, 'plan': plan, 'cold_mode': 'delete'}, Postgres(), product.stores.cold)


def test_restore_volume_is_owner_confirmed_and_sends_the_receipts_own_id(product, monkeypatch, capsys):
    """RR8-P2-02, product side: the one documented repair of a lost offsite copy marker."""
    import data_reset_backup as backup
    compose_gateway(product)
    release_data_reset.command(product.host, arguments(product))
    capsys.readouterr()
    with pytest.raises(RuntimeError, match='^RESET_OWNER_CONFIRMATION_REQUIRED$'):
        release_data_reset.command(product.host, recheck(product, action='restore-volume'))
    real, seen = backup.run, []
    monkeypatch.setattr(backup, 'run', lambda command, receipt, log, *a: (seen.append(a), real(command, receipt, log, *a))[1])
    release_data_reset.command(product.host, recheck(product, action='restore-volume', owner_confirmed=True))
    volume = journal.load(product.stores.settings)['backup_receipt']['volume']
    assert seen == [('--restore-volume', volume)] and last_json(capsys.readouterr().out) == {'restored': volume}


WRITER_CONTAINERS = ('gateway', 'hermes', 'workshop', 'workshop-link')


def interrupted_at_local(product, monkeypatch):
    import data_reset_walk as walk
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['done'] == ['postgres', 'mixed'] and journal.fenced(state) and 'writers_started_at' not in state


@pytest.mark.parametrize('after', ['still running', 'stopped again by hand'])
def test_rr10_a_manual_start_while_fenced_is_refused_and_deletes_none_of_the_new_data(product, monkeypatch, capsys, after):
    """The reviewer's RR10-P0-01 probe: `local` interrupted, then `docker compose up` by hand (no record of ours),
    the service writes, then the documented `delete`. Docker's own start record refuses it before any drain."""
    from test_data_reset_release import manual_start
    compose_gateway(product)
    interrupted_at_local(product, monkeypatch)
    manual_start(product, *WRITER_CONTAINERS)
    written = new_data_under_every_clear_row(product)
    before = {str(path): path.read_bytes() for path in written}
    if after == 'stopped again by hand':
        product.active.difference_update(WRITER_CONTAINERS)
        for name in WRITER_CONTAINERS:
            product.containers[name]['State'].update(Status='exited', Running=False, ExitCode=0)
    product.calls.clear(); capsys.readouterr()
    outcome = None
    try:
        release_data_reset.command(product.host, arguments(product))
    except RuntimeError as error:
        outcome = str(error)
    survived = [path for path in written if path.exists() and path.read_bytes() == before[str(path)]]
    print('RR10_P0 new items written %d, survived %d, outcome %s, drained %s'
          % (len(written), len(survived), outcome, ['drain'] in product.calls))
    assert len(written) == 47 and len(survived) == 47, (len(survived), outcome)
    assert outcome == 'RESET_WRITERS_RAN_SINCE_CUT' and ['drain'] not in product.calls
    assert not any(call[0] == 'stop' for call in product.calls)
    assert last_json(capsys.readouterr().out)['next'].startswith('keep-remaining --owner-confirmed')
    state = journal.load(product.stores.settings)
    assert state['state'] == 'deleting' and 'writers_started_at' in state
    with pytest.raises(RuntimeError, match='^RESET_WRITERS_RAN_SINCE_CUT$'):  # the record stays
        release_data_reset.command(product.host, arguments(product))
    from types import SimpleNamespace
    release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    assert journal.load(product.stores.settings)['state'] == 'kept_remaining'
    assert all(path.exists() and path.read_bytes() == before[str(path)] for path in written)


def test_rr10_a_manual_start_before_recheck_keeps_the_old_plan_from_resuming(product, monkeypatch, capsys):
    from test_data_reset_release import manual_start
    compose_gateway(product)
    interrupted_at_local(product, monkeypatch)
    artifact = Path(product.tmp / 'kit/K/local-0.tar'); good = artifact.read_bytes(); artifact.write_bytes(b'damaged')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    artifact.write_bytes(good)
    manual_start(product, 'gateway')
    with pytest.raises(RuntimeError, match='^RESET_WRITERS_RAN_SINCE_CUT$'):
        release_data_reset.command(product.host, recheck(product, owner_confirmed=True))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and 'writers_started_at' in state


def test_rr10_a_manual_start_in_finishing_makes_the_local_check_unverifiable_not_a_false_alarm(product, monkeypatch,
                                                                                                capsys):
    """Killed (SIGKILL: no recovery start, no record) during the local check, then started by hand."""
    from test_data_reset_release import manual_start
    delivered, _ = compose_gateway(product)

    real, dead = release_data_reset.guard_start, []

    def killed(*args, **kwargs):
        dead.append(True); raise ConnectionError('killed here')

    def guard(host):
        if dead:
            raise SystemExit(137)  # the process is gone before its recovery start
        return real(host)

    with monkeypatch.context() as fault:
        fault.setattr(engine, 'verify', killed)
        fault.setattr(release_data_reset, 'guard_start', guard)
        with pytest.raises(SystemExit):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'finishing' and 'writers_started_at' not in state
    manual_start(product, *WRITER_CONTAINERS)
    new_data_under_every_clear_row(product)
    release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'deleted' and state['verification']['unverifiable']
    assert not any(row['id'].startswith('reset-backup-failed') for row in delivered)


def damaged_after_artifacts(product, monkeypatch, harm):
    """Harm one kept item right after the last destructive stage, before the local check."""
    real_step = engine.step

    def step(settings, value, name, work):
        result = real_step(settings, value, name, work)
        if name == 'artifacts':
            plan = value['plan']
            harm({row['path']: Path(plan['roots'][row['root']]) / row['path'] for row in plan['files']})
        return result

    monkeypatch.setattr(engine, 'step', step)


def corrupt_payment(paths):
    path = next(p for rel, p in paths.items() if rel.endswith('payment.sqlite'))
    path.write_bytes(b'this is not a database' * 64)


def accepted_case_becomes_a_directory(paths):
    path = next(p for rel, p in paths.items() if rel.endswith('accepted-case.json'))
    path.unlink(); path.mkdir(); (path / 'inside').write_text('x')


@pytest.mark.parametrize('harm', [corrupt_payment, accepted_case_becomes_a_directory])
def test_rr10_damaged_kept_data_is_the_serious_failure_fact_never_unverifiable(product, monkeypatch, capsys, harm):
    """The reviewer's RR10-P1-01 probes: a kept sqlite that no longer reads, or a kept file that became a directory.
    Only a connection-class error is retryable; this is a mismatch, so the first run records it."""
    delivered, _ = compose_gateway(product)
    damaged_after_artifacts(product, monkeypatch, harm)
    outcomes = []
    for attempt in range(2):
        try:
            release_data_reset.command(product.host, arguments(product))
            outcomes.append(last_json(capsys.readouterr().out)['state'])
        except RuntimeError as error:
            outcomes.append(str(error))
    state = journal.load(product.stores.settings)
    print('RR10_P1 %s outcomes %s, verification %s' % (harm.__name__, outcomes, state.get('verification')))
    assert outcomes == ['RESET_LOCAL_VERIFY_ERROR'] * 2
    assert state['state'] == 'backup_failed' and state['backup_failure']['check'] == 'local'
    assert 'verification' not in state and WRITERS <= product.active
    assert [row['id'].startswith('reset-backup-failed') for row in delivered] == [True]
    assert '很严重' in delivered[0]['text'] and 'RESET_LOCAL_VERIFY_ERROR' in delivered[0]['text']


def test_only_an_unreachable_postgres_is_a_connection_error(tmp_path):
    import data_reset_postgres
    from data_reset_policy import Unreachable
    for code, stderr, unreachable in ((2, 'psql: error: connection to server failed', True),
                                      (1, 'service "postgres" is not running', True),
                                      (3, 'ERROR:  relation does not exist', False)):
        script = tmp_path / ('psql-%d' % code)
        script.write_text('#!/bin/sh\necho %r >&2\nexit %d\n' % (stderr, code)); script.chmod(0o755)
        with pytest.raises(ValueError) as raised:
            data_reset_postgres.Postgres({'query': [str(script)]}).query('SELECT 1;')
        assert isinstance(raised.value, Unreachable) == unreachable, code
        assert str(raised.value) == ('RESET_POSTGRES_UNREACHABLE' if unreachable else 'RESET_POSTGRES_QUERY_FAILED')


def test_rr10_a_kill_before_the_fenced_alert_is_queued_then_keep_remaining_still_delivers_it(product, monkeypatch,
                                                                                              capsys):
    """The reviewer's RR10-P2-02 probe: the fenced offsite copy failure is persisted, the process dies before any notice is
    queued, the outbox is empty, and the owner's exit is keep-remaining."""
    from types import SimpleNamespace
    delivered, _ = compose_gateway(product)
    interrupted_at_local(product, monkeypatch)
    Path(product.tmp / 'kit/K/local-0.tar').write_bytes(b'damaged')
    with monkeypatch.context() as killed:
        killed.setattr(release_data_reset, 'notify', lambda host, value: None)
        with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
            release_data_reset.command(product.host, arguments(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and journal.fenced(state)
    for path in (product.state / 'notices').glob('*.json'):
        path.unlink()
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):  # a start attempt is still refused
        release_data_reset.guard_start(product.host)
    for path in (product.state / 'notices').glob('*.json'):
        path.unlink()
    release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    assert [row['id'].startswith('reset-backup-failed') for row in delivered] == [True]
    assert delivered[0]['text'] == last_json(capsys.readouterr().out)['owner_alert']
