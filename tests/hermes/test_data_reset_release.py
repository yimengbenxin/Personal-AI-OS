"""The product command with the real release lock/start/stop ordering and synthetic stores and transports."""
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest
from data_reset_fixtures import ROOT, Stores, kit, write
import data_reset_backup as backup
import data_reset_walk as walk
import release
import release_data_reset


@pytest.fixture
def product(tmp_path, monkeypatch):
    (tmp_path / 'stores').mkdir()
    stores = Stores(tmp_path / 'stores')
    state = tmp_path / 'release-state'; state.mkdir()
    (state / 'release.json').write_text(json.dumps({'candidate_release': str(tmp_path)}))
    stores.settings['state_dir'] = str(state / 'data-reset')
    Path(stores.settings['state_dir']).mkdir()
    services = {'gateway': {}, 'hermes': {'depends_on': {'gateway': {}}}, 'workshop': {}, 'workshop-link': {}, 'postgres': {},
                'livekit': {}, 'release-watchdog': {}}
    calls, active = [], {'gateway', 'hermes', 'workshop', 'workshop-link', 'postgres', 'release-watchdog'}
    # Docker's own record of each writer container; started long before any cut.
    containers = {name: {'Created': '2026-01-01T00:00:00.000000000Z', 'State': {
        'Status': 'running', 'Running': True, 'ExitCode': 0, 'StartedAt': '2026-01-01T00:00:01.123456789Z'}}
        for name in ('gateway', 'hermes', 'workshop', 'workshop-link')}
    def run(args, **options):
        calls.append(args)
        if args[0] == 'stop':
            active.difference_update(args)
            for name in set(args) & containers.keys():
                containers[name]['State'].update(Status='exited', Running=False, ExitCode=0)
        if args[0] == 'up':
            active.update(set(args) & services.keys())
            for name in set(args) & containers.keys():
                containers[name]['State'].update(Status='running', Running=True, StartedAt=docker_now())
        if args[:4] == ['ps', '--status', 'running', '--services']:
            return SimpleNamespace(stdout=' '.join(active))
        if args[:2] == ['ps', '-aq']:
            return SimpleNamespace(stdout=args[2] if args[2] in containers else '')
        return SimpleNamespace(stdout='')
    @contextmanager
    def locked():
        with (state / 'release.lock').open('a') as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield stream
    host = SimpleNamespace(config={'profiles': [], 'data_reset': stores.settings}, suffix='', stage='production',
                           release=lambda name: tmp_path, runner=lambda path: run, definition=lambda path: {'services': services},
                           lock_path=lambda: state / 'release.lock', locked=locked)
    write(tmp_path, 'deploy/cloud/.build/production.json', json.dumps(host.config))
    write(tmp_path, 'deploy/cloud/release-contract.json',
          json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']}))
    contexts = []
    def context(host, release_dir, cold=True):
        contexts.append({'writers_active': bool({'gateway', 'hermes', 'workshop', 'workshop-link', 'release-watchdog'} & active),
                         'migrated': any('migrate' in call for call in calls)})
        calls.append(['reset'])
        return stores.settings, None, stores.cold if cold else None
    monkeypatch.setattr(release_data_reset.data_reset_host, 'context', context)
    monkeypatch.setattr(release.release_checks, 'drain', lambda *a, **k: (calls.append(['drain']), {'passed': True})[1])
    monkeypatch.setattr(release.release_checks, 'wait_health', lambda *a: {})
    monkeypatch.setattr(release.release_checks, 'native_ready', lambda *a: {'official_native_ready': True})
    monkeypatch.setattr(release.release_checks, 'postcheck', lambda *a, **kw: {'passed': True})
    monkeypatch.setattr(release_data_reset, 'inspect', lambda container: json.loads(json.dumps(containers[container])),
                        raising=False)
    return SimpleNamespace(stores=stores, host=host, calls=calls, active=active, state=state, tmp=tmp_path, contexts=contexts,
                           containers=containers)


def docker_now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f') + '123Z'  # Docker's nanoseconds, UTC


def manual_start(product, *names):
    """`docker compose up -d` by hand: Docker records the start; nothing of ours runs."""
    for name in names:
        product.active.add(name)
        product.containers[name]['State'].update(Status='running', Running=True, StartedAt=docker_now())


def arguments(product, **changes):
    return SimpleNamespace(**{'action': 'delete', 'operator_apply_rq102': True, 'cold': 'delete',
                              'backup_command': kit(product.tmp / 'kit'), 'verify_hashes': False, **changes})


def index(calls, predicate):
    return next(n for n, call in enumerate(calls) if predicate(call))


def test_delete_stops_migrates_backs_up_deletes_then_starts_and_holds_the_release_lock(product, monkeypatch, capsys):
    held = []
    real = backup.run
    def copying(*args):
        with (product.state / 'release.lock').open('a') as other:
            try:
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                held.append(True)  # Self-ship's host.locked() gets BUSY (75) for the whole copy.
        return real(*args)
    monkeypatch.setattr(backup, 'run', copying)
    release_data_reset.command(product.host, arguments(product))
    output = capsys.readouterr().out
    result = json.loads(output)
    assert result['state'] == 'deleted' and result['verification']['clear_verified'] and held == [True] * 3
    assert 'synthetic-private-history-marker' not in output and 'synthetic-credential-never-print' not in output
    calls = product.calls
    stop = index(calls, lambda c: c[0] == 'stop' and 'gateway' in c)
    assert index(calls, lambda c: c == ['drain']) < stop < index(calls, lambda c: c[0] == 'up' and 'postgres' in c) < calls.index(['reset'])
    assert not any('migrate' in c for c in calls)
    assert calls.index(['reset']) < index(calls, lambda c: c[0] == 'up' and 'gateway' in c)
    assert index(calls, lambda c: c[0] == 'stop' and 'release-watchdog' in c) < calls.index(['reset'])
    assert 'release-watchdog' in product.active and 'gateway' in product.active
    assert product.contexts == [{'writers_active': False, 'migrated': False}]


def test_failure_before_the_receipt_restarts_services_on_unchanged_data(product):
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_RECEIPT_LOCAL$'):
        release_data_reset.command(product.host, arguments(product, backup_command=kit(product.tmp / 'kit', 'files')))
    assert {'gateway', 'hermes', 'release-watchdog'} <= product.active
    assert (Path(product.stores.roots['hermes']) / 'state.db').exists()
    release_data_reset.guard_start(product.host)  # No fence: nothing was deleted.


def test_interruption_after_the_receipt_fences_starts_until_the_same_command_finishes(product, monkeypatch, capsys):
    real = walk.remove
    with monkeypatch.context() as patch:
        patch.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError, match='^RESET_OPERATION_FAILED$'):
            release_data_reset.command(product.host, arguments(product))
    assert not {'gateway', 'hermes', 'release-watchdog'} & product.active
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):
        release_data_reset.guard_start(product.host)
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):
        release.switch(product.host, product.tmp, None)  # Refused before drain, render or any stop.
    product.calls.clear()
    with pytest.raises(RuntimeError, match='^RESET_OPERATION_FAILED$'):
        release_data_reset.command(product.host, arguments(product, backup_command='/nonexistent/never-run'))
    release_data_reset.command(product.host, arguments(product))
    assert json.loads(capsys.readouterr().out.splitlines()[-1])['state'] == 'deleted'
    assert ['drain'] not in product.calls and {'gateway', 'hermes', 'release-watchdog'} <= product.active
    assert product.contexts[-1] == {'writers_active': False, 'migrated': False}  # Forward: no new migration first.
    release_data_reset.guard_start(product.host)


@pytest.mark.parametrize('outcome', ['success', 'backup_failure', 'recovery'])
def test_reset_never_rearms_a_watchdog_retired_by_the_owner_hold(product, monkeypatch, outcome):
    (product.state / 'release.json').unlink(missing_ok=True)
    if outcome == 'backup_failure':
        with pytest.raises(RuntimeError, match='^RESET_BACKUP_RECEIPT_LOCAL$'):
            release_data_reset.command(product.host, arguments(product, backup_command=kit(product.tmp / 'kit', 'files')))
    else:
        if outcome == 'recovery':
            with monkeypatch.context() as fault:
                fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
                with pytest.raises(RuntimeError, match='^RESET_OPERATION_FAILED$'):
                    release_data_reset.command(product.host, arguments(product))
            assert not {'gateway', 'release-watchdog'} & product.active
        release_data_reset.command(product.host, arguments(product))
    assert {'gateway', 'hermes'} <= product.active
    assert 'release-watchdog' not in product.active
    assert not (product.state / 'release.json').exists()
    assert not [c for c in product.calls if c[0] == 'up' and 'release-watchdog' in c]


def test_operator_flag_and_arguments_are_required_before_any_stop(product):
    for changes, code in (({'operator_apply_rq102': False}, 'RESET_OPERATOR_FLAG_REQUIRED'), ({'cold': None}, 'RESET_DELETE_ARGUMENTS'),
                          ({'backup_command': None}, 'RESET_DELETE_ARGUMENTS'),
                          ({'cold': 'untouched'}, 'RESET_DELETE_ARGUMENTS')):
        with pytest.raises(RuntimeError, match='^' + code + '$'):
            release_data_reset.command(product.host, arguments(product, **changes))
    assert product.calls == []


def test_coverage_and_plan_are_read_only(product, capsys):
    before = {str(p): p.read_bytes() for r in product.stores.roots.values() for p in Path(r).rglob('*') if p.is_file()}
    release_data_reset.command(product.host, SimpleNamespace(action='coverage', verify_hashes=True))
    coverage = json.loads(capsys.readouterr().out)
    release_data_reset.command(product.host, SimpleNamespace(action='plan', cold='delete'))
    plan = json.loads(capsys.readouterr().out)
    assert coverage['complete'] is False and plan['cold_objects'] == 3 and plan['clear']['rows'] > 0
    assert {str(p): p.read_bytes() for r in product.stores.roots.values() for p in Path(r).rglob('*') if p.is_file()} == before
    assert not [c for c in product.calls if c[0] in ('stop', 'up')]


def test_retired_quarantine_switch_and_expiry_entry_points_are_gone(tmp_path):
    for argv in (['switch', 'r', '--data-reset', 'RQ-102-N15'], ['data-reset', 'quarantine'], ['data-reset', 'rollback'],
                 ['data-reset', 'expire'], ['data-reset', 'delete', '--cold', 'keep']):
        result = subprocess.run([sys.executable, str(ROOT / 'deploy/cloud/release.py'), '--config', str(tmp_path / 'absent.json'), *argv],
                                capture_output=True, text=True)
        assert result.returncode == 2 and 'invalid choice' in result.stderr or 'unrecognized arguments' in result.stderr
    source = (ROOT / 'deploy/cloud/release.py').read_text()
    assert 'expire(' not in source and 'rollback_cut' not in source and 'restore_switch' not in source
    assert not (ROOT / 'deploy/cloud/paios-data-reset-expire.timer').exists()
    assert not (ROOT / 'deploy/cloud/data_reset_restore.py').exists() and not (ROOT / 'deploy/cloud/data_reset_retention.py').exists()
