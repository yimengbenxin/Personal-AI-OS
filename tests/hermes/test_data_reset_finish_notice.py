"""After the last destructive stage no reset state blocks the service; the owner alert reaches him through the
existing outbox once the gateway is healthy again. The runner models Compose: `exec` into a stopped service fails."""
import json
from datetime import datetime, timezone
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest

from data_reset_fixtures import kit
from test_data_reset_release import product, arguments
import data_reset_delete as engine
import data_reset_manifest as journal
import release
import release_data_reset

WRITERS = {'gateway', 'hermes', 'release-watchdog'}


def compose_gateway(product):
    """The real deliver_notices -> release_checks.notice path; only the gateway's answer is synthetic."""
    delivered, events, inner = [], [], product.host.runner(product.tmp)

    def run(args, **options):
        if args[:2] == ['exec', '-T']:
            if args[2] not in product.active:
                raise subprocess.CalledProcessError(1, ['docker', 'compose', *args])  # service is not running
            if args[2] == 'gateway' and 'scheduled-delivery' in args[-1]:
                body = json.loads(options['input'])
                if body['id'] not in {row['id'] for row in delivered}:  # the gateway deduplicates by notice id
                    delivered.append(body)
                return SimpleNamespace(stdout=json.dumps({'status': 'delivered'}) + '\n')
        return inner(args, **options)

    product.host.runner = lambda path: run
    product.host.event = lambda name, **fields: events.append((name, fields))
    product.host.config['owner'] = {'principal_id': 'synthetic-owner', 'device_id': 'synthetic-phone'}
    product.stores.settings['capacity']['reserve_bytes'] = 0
    return delivered, events


def last_json(output):
    return json.loads([line for line in output.splitlines() if line.startswith('{')][-1])


def test_postdelete_k_damage_starts_the_service_and_delivers_the_alert_after_gateway_health(product, monkeypatch, capsys):
    delivered, events = compose_gateway(product)
    real_step, completed = engine.step, []
    artifact = Path(product.tmp / 'kit/K/local-0.tar')

    def corrupt_after_artifact_cleanup(settings, value, name, work):
        if name not in value['done']:
            completed.append(name)
        result = real_step(settings, value, name, work)
        if name == 'artifacts':
            with artifact.open('r+b') as stream:
                stream.write(b'corrupted after reset')
        return result

    real_notice, during_reset = release.notice, []

    def queue_while_stopped(host, *args, **kwargs):
        real_notice(host, *args, **kwargs)
        during_reset.append(not {'gateway', 'hermes'} & product.active)
        release.deliver_notices(host)  # Gateway is stopped during the reset: this attempt cannot deliver.

    monkeypatch.setattr(engine, 'step', corrupt_after_artifact_cleanup)
    monkeypatch.setattr(release, 'notice', queue_while_stopped)
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    assert WRITERS <= product.active
    assert len(delivered) == 1 and not list((product.state / 'notices').glob('*.json'))

    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and state['backup_failure']['remaining'] == []
    assert completed == list(journal.STAGES)
    fact = release_data_reset.failure_id(state)
    assert during_reset[0] is True and ('notice_pending', {'id': 'reset-backup-failed:' + fact,
                                                         'reason': 'CalledProcessError'}) in events
    release_data_reset.guard_start(product.host)
    receipt = last_json(capsys.readouterr().out)
    assert receipt['state'] == 'backup_failed' and receipt['fenced'] is False
    assert 'local-0.tar' in receipt['owner_alert'] and '服务已照常启动' in receipt['owner_alert']

    notice = delivered[0]
    assert set(notice) == {'principal_id', 'device_id', 'id', 'text', 'captured_at'}
    assert notice['id'] == 'reset-backup-failed:' + fact
    assert notice['text'] == receipt['owner_alert']
    assert notice['captured_at'] == datetime.fromtimestamp(state['backup_failure']['at'], timezone.utc).strftime(
        '%Y-%m-%dT%H:%M:%S.000Z')

    # A rerun neither verifies nor deletes again; the same alert is offered once more and the gateway dedupes it.
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    assert completed == list(journal.STAGES) and len(delivered) == 1 and WRITERS <= product.active
    assert last_json(capsys.readouterr().out)['owner_alert'] == receipt['owner_alert']


def test_unavailable_final_check_starts_the_service_and_a_rerun_only_checks_k(product, monkeypatch, capsys):
    compose_gateway(product)
    real_step, completed = engine.step, []

    def track(settings, value, name, work):
        if name not in value['done']:
            completed.append(name)
        return real_step(settings, value, name, work)

    monkeypatch.setattr(engine, 'step', track)
    command = kit(product.tmp / 'kit', 'postverify-exit')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        release_data_reset.command(product.host, arguments(product, backup_command=command))
    assert journal.load(product.stores.settings)['state'] == 'finishing'
    assert WRITERS <= product.active
    release_data_reset.guard_start(product.host)
    pending = last_json(capsys.readouterr().out)
    assert pending == {'error': 'RESET_BACKUP_COMMAND_FAILED', 'state': 'finishing', 'fenced': False,
                       'plan': pending['plan'], 'receipt': pending['receipt']}

    # The running service writes new history; the rerun must not repeat the local check that preceded `finishing`.
    written = Path(product.stores.roots['hermes']) / 'sessions/after-start.jsonl'
    written.parent.mkdir(exist_ok=True); written.write_text('new conversation')
    release_data_reset.command(product.host, arguments(product, backup_command=command))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted'
    assert completed == list(journal.STAGES)
    assert (product.tmp / 'kit/K.verify-count').read_text() == '3'
    assert WRITERS <= product.active


def test_k_damage_before_the_last_stage_keeps_the_rest_fenced_until_the_owner_command(product, monkeypatch, capsys):
    import data_reset_walk as walk
    delivered, _ = compose_gateway(product)
    history = Path(product.stores.roots['hermes']) / 'state.db'
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError, match='^RESET_OPERATION_FAILED$'):
            release_data_reset.command(product.host, arguments(product))
    assert journal.load(product.stores.settings)['state'] == 'deleting' and history.exists()
    capsys.readouterr()
    with Path(product.tmp / 'kit/K/local-0.tar').open('r+b') as stream:
        stream.write(b'damaged before the local stage')

    real_step, ran = engine.step, []
    monkeypatch.setattr(engine, 'step', lambda s, v, name, w: (ran.append(name), real_step(s, v, name, w))[1])
    for attempt in range(2):  # The failure is one persisted fact: a rerun reports it and deletes nothing more.
        with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
            release_data_reset.command(product.host, arguments(product))
        assert journal.load(product.stores.settings)['state'] == 'backup_failed'
        receipt = last_json(capsys.readouterr().out)
        assert receipt['fenced'] is True and '尚未删除的原件全部保留' in receipt['owner_alert']
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and ran == []
    assert state['backup_failure']['done'] == ['postgres', 'mixed']
    assert state['backup_failure']['remaining'] == ['local', 'packages', 'epoch', 'cold', 'artifacts']
    assert any(row['rel'] == 'local-0.tar' for row in state['backup_failure']['failed'])
    assert history.exists() and not WRITERS & product.active and delivered == []
    assert len(list((product.state / 'notices').glob('reset-backup-failed-*.json'))) == 1
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):
        release_data_reset.guard_start(product.host)

    owner = SimpleNamespace(action='keep-remaining', owner_confirmed=False)
    with pytest.raises(RuntimeError, match='^RESET_OWNER_CONFIRMATION_REQUIRED$'):
        release_data_reset.command(product.host, owner)
    assert not WRITERS & product.active
    owner.owner_confirmed = True
    release_data_reset.command(product.host, owner)
    decided = last_json(capsys.readouterr().out)
    assert decided['state'] == 'kept_remaining' and decided['fenced'] is False
    assert decided['kept']['remaining'] == ['local', 'packages', 'epoch', 'cold', 'artifacts']
    assert WRITERS <= product.active and history.exists() and ran == []
    assert len(delivered) == 1 and delivered[0]['text'] == receipt['owner_alert']
    release_data_reset.guard_start(product.host)

    with pytest.raises(RuntimeError, match='^RESET_KEPT_REMAINING_FINAL$'):  # final: a new reset, if ever
        release_data_reset.command(product.host, arguments(product))
    assert history.exists() and ran == [] and WRITERS <= product.active


def test_the_owner_command_applies_only_to_a_fenced_k_failure(product):
    with pytest.raises(RuntimeError, match='^RESET_OWNER_DECISION_NOT_APPLICABLE$'):
        release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    assert not [c for c in product.calls if c[0] == 'up']


def test_host_tree_k_damage_after_deletion_becomes_the_same_failure_fact_and_alert(product, capsys):
    delivered, _ = compose_gateway(product)
    release_data_reset.command(product.host, arguments(product))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted'
    failed = [{'rel': 'host/000-mirror.tar', 'problem': 'SHA256'}]
    release_data_reset.host_copy_failed(product.host, product.stores.settings, failed)
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and not journal.fenced(state)
    assert state['backup_failure']['failed'] == failed and state['backup_failure']['remaining'] == []
    release_data_reset.guard_start(product.host)
    release.deliver_notices(product.host)
    assert len(delivered) == 1 and 'host/000-mirror.tar' in delivered[0]['text']
    with pytest.raises(ValueError, match='^RESET_HOST_FAILURE_STATE$'):
        release_data_reset.host_copy_failed(product.host, product.stores.settings, failed)
