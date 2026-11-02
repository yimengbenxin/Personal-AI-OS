"""RR12-P2-01: an owner notice is a projection of one persisted failure fact, so a second fact is a second notice.
The gateway double does what the real one does: the same id with the same bytes is delivered once, the same id
with different bytes is a 409 (SCHEDULE_DELIVERY_CONFLICT)."""
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest

from data_reset_fixtures import kit
from test_data_reset_finish_notice import WRITERS, compose_gateway, last_json
from test_data_reset_post_checks import damaged, recheck
from test_data_reset_release import product, arguments  # noqa: F401  (fixture)
import data_reset_delete as engine
import data_reset_manifest as journal
import data_reset_walk as walk
import release
import release_data_reset


def strict_gateway(product):
    """compose_gateway's runner, with the real gateway's byte comparison on a repeated id."""
    delivered, events = compose_gateway(product)
    inner = product.host.runner(product.tmp)
    seen = {}

    def run(args, **options):
        if args[:2] == ['exec', '-T'] and args[2] == 'gateway' and args[2] in product.active and 'scheduled-delivery' in args[-1]:
            body = json.loads(options['input'])
            if seen.setdefault(body['id'], options['input']) != options['input']:
                raise subprocess.CalledProcessError(1, ['docker', 'compose', *args])  # 409
        return inner(args, **options)

    product.host.runner = lambda path: run
    return delivered, events


def outbox(product):
    return sorted((product.state / 'notices').glob('*.json'))


def second_failure_fact(product, monkeypatch, capsys):
    """The reviewer's sequence: an offsite copy failure mid-delete (fact A, alert queued while the service is down), offsite copy good
    again, recheck --owner-confirmed, delete finishes and the local check fails (fact B)."""
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, arguments(product))
    artifact = Path(product.tmp / 'kit/K/local-0.tar'); good = artifact.read_bytes(); artifact.write_bytes(b'damaged')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    first = journal.load(product.stores.settings)['backup_failure']
    assert first['remaining'] and len(outbox(product)) == 1  # A is queued and could not be delivered
    artifact.write_bytes(good)
    release_data_reset.command(product.host, recheck(product, owner_confirmed=True))
    assert journal.load(product.stores.settings)['state'] == 'deleting'
    with monkeypatch.context() as fault:
        fault.setattr(engine, 'verify', lambda *a, **k: (_ for _ in ()).throw(ValueError('RESET_KEEP_HASH_CHANGED')))
        with pytest.raises(RuntimeError, match='^RESET_KEEP_HASH_CHANGED$'):
            release_data_reset.command(product.host, arguments(product))
    capsys.readouterr()
    return first, journal.load(product.stores.settings)['backup_failure']


def test_a_second_failure_fact_reaches_the_owner_and_the_stale_first_alert_is_withdrawn(product, monkeypatch, capsys):
    delivered, events = strict_gateway(product)
    first, second = second_failure_fact(product, monkeypatch, capsys)
    assert first != second and second['check'] == 'local'
    release.deliver_notices(product.host)  # the service is up now: whatever is queued goes out
    alerts = [row for row in delivered if row['id'].startswith('reset-backup-failed')]
    assert [row['text'] for row in alerts] == [release_data_reset.alert(journal.load(product.stores.settings))]
    assert 'RESET_KEEP_HASH_CHANGED' in alerts[0]['text'] and '很严重' in alerts[0]['text'] and '服务暂停' not in alerts[0]['text']
    assert outbox(product) == [] and not any(name == 'notice_pending' and WRITERS <= product.active for name, _ in events[-1:])
    release.deliver_notices(product.host)  # every later start offers it again: same id, same bytes
    assert len(alerts) == 1 and outbox(product) == []


def test_the_same_fact_queued_again_is_the_same_notice(product, monkeypatch, capsys):
    delivered, _ = strict_gateway(product)
    restore = damaged(product, monkeypatch, 'artifacts')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    names = [path.name for path in outbox(product)] or [row['id'].replace(':', '-') + '.json' for row in delivered]
    value = journal.load(product.stores.settings)
    for _ in range(3):
        release_data_reset.queue_alert(product.host, value)
    assert [path.name for path in outbox(product)] in ([], names) and len(delivered) == 1
    assert delivered[0]['id'].startswith('reset-backup-failed:' + value['plan']['preimage'] + ':')


def test_a_new_failure_fact_withdraws_the_undelivered_resolution_of_the_older_one(product, monkeypatch, capsys):
    """Outbox order is by name: a stale 'resolved' queued behind the new alert would tell him it was all cleared."""
    delivered, _ = strict_gateway(product)
    restore = damaged(product, monkeypatch, 'artifacts')
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_INTEGRITY$'):
        release_data_reset.command(product.host, arguments(product))
    restore()
    gateway = 'gateway'
    product.active.discard(gateway)  # the owner cannot be reached while the next facts are recorded
    delivered.clear()
    release_data_reset.command(product.host, recheck(product))
    assert any(path.name.startswith('reset-backup-resolved-') for path in outbox(product))
    release_data_reset.host_copy_failed(product.host, product.stores.settings, [{'rel': 'legacy-tree', 'problem': 'MISSING'}])
    names = [path.name for path in outbox(product)]
    assert len(names) == 1 and names[0].startswith('reset-backup-failed-')
    product.active.add(gateway)
    release.deliver_notices(product.host)
    assert [row['id'].split(':')[0] for row in delivered] == ['reset-backup-failed'] and 'legacy-tree' in delivered[0]['text']
    assert outbox(product) == []
