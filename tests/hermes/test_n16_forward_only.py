"""A failed N16 boot after the real v3 open retains the candidate and never starts N15."""
from contextlib import ExitStack, closing
import fcntl
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import release_watchdog
import watchdog_platform
from test_release import Stack, owner_hold_file
from test_release_watchdog import FakeDocker, record


def test_release_backup_contract_matches_current_timeline(tmp_path):
    source = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src/timeline.ts'
    script = ('import {Timeline} from ' + json.dumps(source.as_uri()) + ';'
              'const timeline=new Timeline({directory:process.argv[1]});await timeline.close();')
    subprocess.run(['node', '--input-type=module', '-e', script, str(tmp_path)], check=True, capture_output=True)
    with sqlite3.connect(tmp_path / 'timeline.sqlite') as db:
        schema = db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0]
    contract = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['store_backup']
    assert (contract['schema'], contract['target_schema']) == (schema, schema)


class N16ForwardOnly(unittest.TestCase):
    def test_failure_after_real_v3_open_never_starts_the_previous_binary(self):
        contract = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())
        self.assertTrue(contract['forward_only'])
        with tempfile.TemporaryDirectory() as folder, ExitStack() as patches:
            root = Path(folder).resolve()
            for name in ('old', 'candidate'):
                (root / 'releases' / name / '.release').mkdir(parents=True)
                (root / 'releases' / name / 'deploy/cloud').mkdir(parents=True)
                (root / 'releases' / name / 'deploy/cloud/release-contract.json').write_text(
                    json.dumps({'service_roles': contract['service_roles']}))
            current, candidate = root / 'releases/old', root / 'releases/candidate'
            (root / 'current').symlink_to(current)
            images = {role: 'sha256:' + 'a' * 64 for role in ('front', 'gateway', 'hermes', 'workshop', 'watchdog')}
            (candidate / '.release/accepted.json').write_text(json.dumps({'commit': 'c' * 40, 'images': images}))
            hold = root / 'hold.json'
            hold.write_text(json.dumps({'schema': release.OWNER_HOLD_SCHEMA, 'commit': 'c' * 40,
                'owner_words': 'synthetic candidate hold', 'authorized_at': release.now().isoformat()}))
            host = release.Host({'root': str(root), 'stage': 'production', 'project': 'fixture', 'profiles': ['production']})
            host.state = root / 'state'; host.state.mkdir()
            started, watchdog = [], []
            store = root / 'timeline'
            script = ('import {Timeline} from ' + json.dumps((ROOT / '01-product-half-finished/backend/services/'
                'personal-aios-integration/src/timeline.ts').as_uri()) + ';'
                'const timeline=new Timeline({directory:process.argv[1]});await timeline.close();')
            def start(h, rel, run, receipt, before_services=None, migrate=False):
                started.append(rel.name)
                subprocess.run(['node', '--input-type=module', '-e', script, str(store)], check=True,
                               capture_output=True, text=True)
                raise RuntimeError('SYNTHETIC_FAILURE_AFTER_V3_OPEN')
            definition = {'services': {'postgres': {'command': ['postgres', '-p', '5432'],
                'environment': {'POSTGRES_USER': 'fixture', 'POSTGRES_DB': 'fixture'}}}}
            for name, replacement in {
                'start': start, 'stop_writers': lambda *a: None, 'candidate_env': lambda *a: None,
                'render': lambda *a: None, 'front': lambda *a: {'changed': False},
                'watchdog_record': lambda *a: watchdog.append(a),
            }.items():
                patches.enter_context(patch.object(release, name, replacement))
            patches.enter_context(patch.object(host, 'definition', return_value=definition))
            patches.enter_context(patch.object(host, 'runner', return_value=lambda *a, **k: None))
            patches.enter_context(patch.object(release.release_build, 'image_id', side_effect=lambda value: value))
            patches.enter_context(patch.object(release.release_checks, 'drain', return_value={'passed': True}))
            with (root / 'lock').open('a') as lock, self.assertRaisesRegex(RuntimeError, 'FAILURE_AFTER_V3_OPEN'):
                release.switch(host, candidate, lock, owner_authorization=hold)
            with sqlite3.connect(store / 'timeline.sqlite') as db:
                self.assertEqual(db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0],
                                 contract['store_backup']['target_schema'])
            self.assertEqual(started, ['candidate'])
            self.assertEqual((root / 'current').resolve(), candidate)
            self.assertEqual(watchdog, [])
            receipt = json.loads(next((candidate / '.release').glob('switch-*.json')).read_text())
            self.assertEqual(receipt['immediate_rollback'], {'skipped': 'OWNER_NO_AUTO_ROLLBACK'})


def test_owner_hold_retires_running_n15_watchdog_before_flip_and_timer_expiry(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, fail_start=True)
    old, candidate, older = (stack.root / 'releases' / name for name in ('old', 'cand', 'older'))
    (older / '.release').mkdir(parents=True)
    (older / 'deploy/cloud').mkdir(parents=True)
    (older / 'deploy/cloud/release-contract.json').write_text(
        json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']}))
    watchdog_platform.point(stack.root, 'previous', older)
    armed = stack.host.state / 'release.json'
    previous = {**record(), 'root': str(stack.root), 'candidate_release': str(old),
                'previous_release': str(older),
                'previous_compose': str(older / '.release/watchdog-drill-1.compose.json')}
    armed.write_text(json.dumps(release_watchdog.validate(previous)))
    services = stack.host.definition(old)['services']
    services.update({name: {} for name in ('gateway', 'hermes', 'workshop', 'workshop-link', 'release-watchdog')})
    active, at_flip = set(services), []
    def runner(selected):
        def run(args, **options):
            if args[0] == 'stop':
                with stack.host.lock_path().open('a') as other:
                    with pytest.raises(BlockingIOError):
                        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                active.difference_update(args)
            return SimpleNamespace(stdout=' '.join(active) if args[0] == 'ps' else '')
        return run
    monkeypatch.setattr(stack.host, 'runner', runner)
    monkeypatch.setattr(release, 'stop_writers', release.release_compose.stop_writers)
    flip = stack.host.flip
    def flip_candidate(*args, **kwargs):
        at_flip.append((armed.exists(), 'release-watchdog' in active))
        return flip(*args, **kwargs)
    monkeypatch.setattr(stack.host, 'flip', flip_candidate)
    legacy, clock = FakeDocker(), [0]
    legacy.healthy = False  # Stopped N15 containers still have N15 image IDs.
    def legacy_rollback(contract):
        legacy.rollbacks.append(contract)
        watchdog_platform.move_pair(stack.root, [older, old], context={'operation': 'watchdog'})
        stack.started.append('older')
    legacy.rollback = legacy_rollback
    watchdog = release_watchdog.Watchdog(legacy, lambda: clock[0], lambda: clock[0])
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='CORE_POSTCHECK_FAILED'):
        release.switch(stack.host, candidate, lock, owner_authorization=owner_hold_file(tmp_path))
    for clock[0] in (0, 10, 100):
        if 'release-watchdog' in active and armed.exists():
            watchdog.tick(json.loads(armed.read_text()), legacy.state)
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    assert legacy.rollbacks == [] and at_flip == [(False, False)]
    assert not armed.exists() and 'release-watchdog' not in active


@pytest.mark.parametrize('change, reason', [('retired', 'WATCHDOG_NOT_ARMED'),
    ('pointer', 'WATCHDOG_CANDIDATE_NOT_CURRENT'), ('contract', 'WATCHDOG_CONTRACT_SUPERSEDED')])
def test_watchdog_rollback_authority_requires_the_current_armed_candidate(tmp_path, monkeypatch, change, reason):
    state = tmp_path / 'watchdog'; state.mkdir()
    candidate, previous, newer = (tmp_path / 'releases' / name for name in ('cand', 'prev', 'newer'))
    for selected in (candidate, previous, newer):
        (selected / '.release').mkdir(parents=True)
    watchdog_platform.point(tmp_path, 'current', newer if change == 'pointer' else candidate)
    watchdog_platform.point(tmp_path, 'previous', previous)
    contract = {**record(), 'root': str(tmp_path), 'candidate_release': str(candidate),
                'previous_release': str(previous)}
    if change != 'retired':
        (state / 'release.json').write_text(json.dumps({**contract,
            'release_id': 'newer-attempt'} if change == 'contract' else contract))
    before = watchdog_platform.pointer_pair(tmp_path)
    platform = watchdog_platform.Platform(state)
    execute, engine = MagicMock(), MagicMock()
    monkeypatch.setattr(watchdog_platform.os, 'execvpe', execute)
    monkeypatch.setattr(watchdog_platform, 'engine', engine)
    with (state / 'release.lock').open('a') as lock:
        platform.lock = lock
        with pytest.raises(ValueError, match='^' + reason + '$'):
            platform.rollback(contract)
    assert watchdog_platform.pointer_pair(tmp_path) == before
    execute.assert_not_called()
    engine.assert_not_called()


def timeline_stack(tmp_path, monkeypatch, schema='paios.timeline-store.v2', fail_start=False, mount_kind='bind', data_root='/custom',
                   contract_schema='paios.timeline-store.v2'):
    import release_migrations
    stack = Stack(tmp_path, monkeypatch, fail_start=fail_start)
    old, candidate = (stack.root / 'releases' / name for name in ('old', 'cand'))
    contract = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())
    contract.pop('required_capability_packages', None)  # These fixtures exercise the earlier Timeline-only contract.
    contract.pop('task_watchdog', None)
    contract['store_backup']['schema'] = contract_schema
    declaration = candidate / 'deploy/cloud/release-contract.json'
    declaration.parent.mkdir(parents=True, exist_ok=True)
    declaration.write_text(json.dumps(contract))
    owner = tmp_path / 'owner'; (owner / 'timeline').mkdir(parents=True)
    store = owner / 'timeline/timeline.sqlite'
    with sqlite3.connect(store) as db:
        db.executescript('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE facts(value TEXT);')
        db.execute('INSERT INTO meta VALUES (?,?)', ('schema', schema))
        db.execute('INSERT INTO facts VALUES (?)', ('owner fact',))
    store.chmod(0o600)
    owner.chmod(0o700)
    config = tmp_path / 'cloud.json'
    config.write_text(json.dumps({'storage_root': json.loads((ROOT / 'deploy/cloud/cloud.json').read_text())['storage_root'],
                                  'timeline': {'enabled': True}}))
    definition = stack.host.definition(old)
    definition['volumes'] = {'fixture-owner': {'name': 'fixture-owner-volume'}}
    decoy = tmp_path / 'decoy'; decoy.mkdir()
    definition['services']['gateway'] = {'image': 'fixture-image',
        'environment': {'PAIOS_DATA_ROOT': data_root, 'PAIOS_CONFIG_ROOT': '/etc/paios'}, 'volumes': [
        {'type': 'bind', 'source': str(decoy), 'target': '/custom'},
        {'type': mount_kind, 'source': str(owner) if mount_kind == 'bind' else 'fixture-owner', 'target': data_root + '/central-storage'},
        {'type': 'bind', 'source': str(config), 'target': '/etc/paios/cloud.json'}]}
    real_run = subprocess.run
    def docker(args, **options):
        if args[:3] == ['docker', 'volume', 'inspect']:
            return SimpleNamespace(stdout='[]')
        if args[0] == 'compose-fixture':
            return SimpleNamespace(stdout=json.dumps(definition))
        script = args[-1]
        node = 'node' in args
        if node:
            script = script.replace('/opt/paios/', str(ROOT) + '/')
        copied = False
        for index, value in enumerate(args):
            if value == '--mount':
                mount = dict(item.split('=', 1) for item in args[index + 1].split(',') if '=' in item)
                actual = str(owner) if mount['src'] == 'fixture-owner-volume' else mount['src']
                script = script.replace(mount['dst'], actual)
                copied = copied or mount['dst'] == '/backup'
        if not node:
            stack.events.append('backup' if copied else 'schema')
        return real_run(['node', '--input-type=module', '-e', script] if node else [sys.executable, '-c', script], **options)
    monkeypatch.setattr(release_migrations.subprocess, 'run', docker)
    return stack, old, candidate, store


@pytest.mark.parametrize('fail_start', [False, True])
@pytest.mark.parametrize('mount_kind', ['bind', 'volume'])
@pytest.mark.parametrize('data_root', ['/custom', '/var/lib/paios'])
def test_normal_upgrade_retires_watchdog_and_backs_up_wal_before_open(tmp_path, monkeypatch, fail_start, mount_kind, data_root):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, fail_start=fail_start, mount_kind=mount_kind, data_root=data_root)
    armed = stack.host.state / 'release.json'; armed.write_text('{}')
    # Leave a committed WAL frame with an open writer connection; backup must preserve it.
    writer = sqlite3.connect(store)
    writer.execute('PRAGMA journal_mode=WAL')
    writer.execute("INSERT INTO facts VALUES ('WAL fact')"); writer.commit()
    original = release.start
    def start(host, selected, run, receipt, **kwargs):
        assert not armed.exists()
        backup = Path(receipt['timeline_backup'])
        assert backup.stat().st_mode & 0o777 == 0o600
        with sqlite3.connect(backup) as db:
            assert db.execute('SELECT value FROM facts').fetchall() == [('owner fact',), ('WAL fact',)]
            assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0].endswith('.v2')
        with sqlite3.connect(store) as db:
            db.execute("UPDATE meta SET value='paios.timeline-store.v3'")
        return original(host, selected, run, receipt, **kwargs)
    monkeypatch.setattr(release, 'start', start)
    try:
        with stack.host.locked() as lock:
            if fail_start:
                with pytest.raises(RuntimeError, match='CORE_POSTCHECK_FAILED'):
                    release.switch(stack.host, candidate, lock)
            else:
                receipt = release.switch(stack.host, candidate, lock)
                assert receipt['watchdog'] == 'disabled_by_forward_only'
    finally:
        writer.close()
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    assert 'prepare' not in stack.events and 'arm' not in stack.events
    assert stack.events.index('stop') < stack.events.index('backup')


@pytest.mark.parametrize('schema', ['paios.timeline-store.v1', 'paios.timeline-store.v2'])
def test_current_contract_backs_up_legacy_store_before_switch(tmp_path, monkeypatch, schema):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, schema,
                                                  contract_schema='paios.timeline-store.v3')
    with stack.host.locked() as lock:
        receipt = release.switch(stack.host, candidate, lock)
    with sqlite3.connect(receipt['timeline_backup']) as backup:
        assert backup.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == schema
        assert backup.execute('SELECT value FROM facts').fetchall() == [('owner fact',)]
    assert receipt['watchdog'] == 'disabled_by_forward_only'
    assert stack.events.index('stop') < stack.events.index('backup')


def test_upgrade_from_an_older_declared_target_backs_up_and_disables_rollback(tmp_path, monkeypatch):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, contract_schema='paios.timeline-store.v3')
    contract = json.loads((candidate / 'deploy/cloud/release-contract.json').read_text())
    contract['store_backup'].update(schema='paios.timeline-store.v2', target_schema='paios.timeline-store.v2',
                                    migration_schemas=['paios.timeline-store.v1'])
    declaration = old / 'deploy/cloud/release-contract.json'; declaration.parent.mkdir(parents=True, exist_ok=True)
    declaration.write_text(json.dumps(contract))
    with stack.host.locked() as lock:
        receipt = release.switch(stack.host, candidate, lock)
    with sqlite3.connect(receipt['timeline_backup']) as backup:
        assert backup.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == 'paios.timeline-store.v2'
        assert backup.execute('SELECT value FROM facts').fetchall() == [('owner fact',)]
    assert receipt['watchdog'] == 'disabled_by_forward_only'
    assert stack.events.index('stop') < stack.events.index('backup')
    with sqlite3.connect(store) as db:
        db.execute("UPDATE meta SET value='paios.timeline-store.v3' WHERE key='schema'")
    with stack.host.locked(), pytest.raises(RuntimeError, match='TIMELINE_FORWARD_ONLY_ROLLBACK_BLOCKED'):
        release.rollback(stack.host, 'manual')
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']


@pytest.mark.parametrize('operation', ['switch', 'manual', 'emergency', 'watchdog'])
def test_v3_rejects_legacy_target_before_stopping_or_moving(tmp_path, monkeypatch, operation):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, 'paios.timeline-store.v3')
    watchdog_platform.point(stack.root, 'current', candidate)
    watchdog_platform.point(stack.root, 'previous', old)
    before = stack.pointers()
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='TIMELINE_FORWARD_ONLY_ROLLBACK_BLOCKED'):
        if operation == 'switch':
            (old / '.release/accepted.json').write_text((candidate / '.release/accepted.json').read_text())
            release.switch(stack.host, old, lock)
        elif operation == 'watchdog':
            previous_compose = old / '.release/watchdog-drill-1.compose.json'
            previous_compose.write_text(json.dumps({'services': stack.host.definition(old)['services']}))
            contract = {**record(), 'root': str(stack.root), 'candidate_release': str(candidate),
                        'previous_release': str(old), 'previous_compose': str(previous_compose)}
            (stack.host.state / 'release.json').write_text(json.dumps(contract))
            platform = watchdog_platform.Platform(stack.host.state); platform.lock = lock
            monkeypatch.setattr(release.release_compose, 'command', lambda *a, **k: ['compose-fixture'])
            platform.rollback(contract)
        else:
            release.rollback(stack.host, operation)
    assert stack.pointers() == before and stack.started == []
    assert 'stop' not in stack.events and 'prepare' not in stack.events


@pytest.mark.parametrize('fail_start', [False, True])
def test_v3_to_v3_keeps_normal_switch_and_rollback(tmp_path, monkeypatch, fail_start):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, 'paios.timeline-store.v3',
                                                  fail_start=fail_start, contract_schema='paios.timeline-store.v3')
    declaration = old / 'deploy/cloud/release-contract.json'; declaration.parent.mkdir(parents=True, exist_ok=True)
    declaration.write_text((candidate / 'deploy/cloud/release-contract.json').read_text())
    with stack.host.locked() as lock:
        if fail_start:
            with pytest.raises(RuntimeError, match='CORE_POSTCHECK_FAILED'):
                release.switch(stack.host, candidate, lock)
        else:
            receipt = release.switch(stack.host, candidate, lock)
            assert receipt['watchdog'] == 'armed'
            release.rollback(stack.host, 'emergency')
    assert stack.started == ['cand', 'old']
    assert 'backup' not in stack.events and stack.pointers() == ('old', 'cand')


@pytest.mark.parametrize('operation', ['switch', 'manual'])
def test_v3_to_v3_recovers_after_writer_stop_fails(tmp_path, monkeypatch, operation):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, 'paios.timeline-store.v3',
                                                  contract_schema='paios.timeline-store.v3')
    declaration = old / 'deploy/cloud/release-contract.json'; declaration.parent.mkdir(parents=True, exist_ok=True)
    declaration.write_text((candidate / 'deploy/cloud/release-contract.json').read_text())
    if operation == 'manual':
        watchdog_platform.point(stack.root, 'previous', candidate)
    def fail_stop(host, run):
        stack.events.append('stop')
        raise RuntimeError('STOP_FAILED')
    monkeypatch.setattr(release, 'stop_writers', fail_stop)
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='STOP_FAILED'):
        if operation == 'switch':
            release.switch(stack.host, candidate, lock)
        else:
            release.rollback(stack.host, 'manual')
    assert stack.pointers() == ('old', 'cand' if operation == 'manual' else None) and stack.started == ['old']
    assert 'backup' not in stack.events


@pytest.mark.parametrize('state', ['missing', 'unknown', 'null', 'unsupported'])
@pytest.mark.parametrize('operation', ['switch', 'rollback'])
def test_unknown_schema_refuses_before_service_or_pointer_changes(tmp_path, monkeypatch, state, operation):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    if state == 'missing':
        store.unlink()
    else:
        with sqlite3.connect(store) as db:
            db.execute("UPDATE meta SET value=NULL WHERE key='schema'" if state == 'null' else
                       "UPDATE meta SET value='unsupported' WHERE key='schema'" if state == 'unsupported' else
                       "DELETE FROM meta WHERE key='schema'")
    if operation == 'rollback':
        watchdog_platform.point(stack.root, 'current', candidate)
        watchdog_platform.point(stack.root, 'previous', old)
    before = stack.pointers()
    expected = 'TIMELINE_SCHEMA_UNSUPPORTED' if state == 'unsupported' else 'TIMELINE_SCHEMA_CHECK_FAILED'
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match=expected):
        if operation == 'switch':
            release.switch(stack.host, candidate, lock)
        else:
            release.rollback(stack.host, 'emergency')
    assert stack.pointers() == before and stack.started == []
    assert 'stop' not in stack.events and 'prepare' not in stack.events
    assert store.exists() == (state != 'missing')


def test_rollback_into_unopened_candidate_backs_up_before_v3_open(tmp_path, monkeypatch):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    watchdog_platform.point(stack.root, 'previous', candidate)
    original = release.start
    def start(host, selected, run, receipt):
        backup = Path(receipt['timeline_backup'])
        with sqlite3.connect(backup) as db:
            assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == 'paios.timeline-store.v2'
            assert db.execute('SELECT value FROM facts').fetchall() == [('owner fact',)]
        with sqlite3.connect(store) as db:
            db.execute("UPDATE meta SET value='paios.timeline-store.v3'")
        return original(host, selected, run, receipt)
    monkeypatch.setattr(release, 'start', start)
    with stack.host.locked():
        receipt = release.rollback(stack.host, 'manual')
    assert stack.started == ['cand'] and stack.pointers() == ('cand', 'old')
    assert Path(receipt['timeline_backup']).is_file()
    assert stack.events.index('stop') < stack.events.index('backup')


def test_switch_resolves_relative_storage_against_gateway_config_root(tmp_path, monkeypatch):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    gateway = stack.host.definition(old)['services']['gateway']
    gateway['environment']['PAIOS_CONFIG_ROOT'] = '/custom/config/deploy'
    for mount in gateway['volumes']:
        if mount['target'] == '/custom/central-storage':
            mount['target'] = '/custom/owner-stores'
        elif mount['target'] == '/etc/paios/cloud.json':
            Path(mount['source']).write_text(json.dumps({'storage_root': '../../owner-stores'}))
    with stack.host.locked() as lock:
        receipt = release.switch(stack.host, candidate, lock)
    with sqlite3.connect(receipt['timeline_backup']) as db:
        assert db.execute('SELECT value FROM facts').fetchall() == [('owner fact',)]
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']


@pytest.mark.parametrize('operation', ['switch', 'manual', 'watchdog'])
@pytest.mark.parametrize('unopened_current', [False, True])
def test_backup_failure_recovers_only_a_compatible_current_writer(tmp_path, monkeypatch, operation, unopened_current):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    watchdog_platform.point(stack.root, 'previous', candidate)
    before = stack.pointers()
    if unopened_current:
        declaration = old / 'deploy/cloud/release-contract.json'; declaration.parent.mkdir(parents=True, exist_ok=True)
        declaration.write_text((candidate / 'deploy/cloud/release-contract.json').read_text())
    armed = stack.host.state / 'release.json'
    services = stack.host.definition(old)['services']
    services.update({name: {'image': 'sha256:' + 'a' * 64} for name in ('hermes', 'workshop', 'workshop-link', 'release-watchdog')})
    previous_compose = candidate / '.release/watchdog-drill-1.compose.json'
    previous_compose.write_text(json.dumps({'services': services}))
    contract = {**record(), 'root': str(stack.root), 'candidate_release': str(old),
                'previous_release': str(candidate), 'previous_compose': str(previous_compose)}
    armed.write_text(json.dumps(contract))
    active = {'gateway', 'hermes', 'workshop', 'workshop-link', 'release-watchdog'}
    def run(args, **options):
        if args[0] == 'ps':
            return SimpleNamespace(stdout=' '.join(active))
        if args[0] == 'stop':
            active.difference_update(args)
        if args[0] == 'up':
            active.update(name for name in services if name in args)
        return SimpleNamespace(stdout='')
    monkeypatch.setattr(stack.host, 'runner', lambda _: run)
    monkeypatch.setattr(release, 'stop_writers', release.release_compose.stop_writers)
    # Fail the external backup container before it can open any candidate process.
    docker = release.subprocess.run
    def fail_backup(args, **options):
        if '/backup' in ' '.join(args):
            raise subprocess.CalledProcessError(1, args, stderr='synthetic full disk')
        if args[0] == 'compose-fixture':
            if args[1] == 'config':
                return SimpleNamespace(stdout=json.dumps(stack.host.definition(old)))
            return run(args[1:], **options)
        return docker(args, **options)
    monkeypatch.setattr(release.subprocess, 'run', fail_backup)
    if operation == 'watchdog':
        monkeypatch.setattr(release.release_compose, 'command', lambda *a, **k: ['compose-fixture'])
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='synthetic full disk'):
        if operation == 'switch':
            release.switch(stack.host, candidate, lock)
        elif operation == 'manual':
            release.rollback(stack.host, 'manual')
        else:
            platform = watchdog_platform.Platform(stack.host.state); platform.lock = lock
            platform.rollback(contract)
    assert stack.pointers() == before
    assert stack.started == (['old'] if operation != 'watchdog' and not unopened_current else [])
    if unopened_current:
        assert not {'gateway', 'hermes', 'workshop', 'workshop-link'} & active
        if operation != 'watchdog':
            assert not armed.exists() and 'release-watchdog' not in active
    else:
        assert json.loads(armed.read_text()) == contract
        assert 'release-watchdog' in active
        if operation == 'watchdog':
            assert {'gateway', 'hermes', 'workshop', 'workshop-link'} <= active
    with sqlite3.connect(store) as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == 'paios.timeline-store.v2'


def test_preflip_recovery_that_opens_v3_keeps_prior_watchdog_retired(tmp_path, monkeypatch):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    declaration = old / 'deploy/cloud/release-contract.json'; declaration.parent.mkdir(parents=True, exist_ok=True)
    declaration.write_text((candidate / 'deploy/cloud/release-contract.json').read_text())
    armed = stack.host.state / 'release.json'; armed.write_text(json.dumps(record()))
    stack.host.definition(old)['services']['release-watchdog'] = {}
    active = {'release-watchdog'}
    def run(args, **options):
        if args[0] == 'stop':
            active.difference_update(args)
        elif args[0] == 'up' and 'release-watchdog' in args:
            active.add('release-watchdog')
        return SimpleNamespace(stdout=' '.join(active) if args[0] == 'ps' else '')
    monkeypatch.setattr(stack.host, 'runner', lambda _: run)
    def prepare(*args):
        def apply():
            raise RuntimeError('SYNTHETIC_AFTER_SUCCESSFUL_BACKUP')
        apply.verify_before_stop = lambda: None
        apply.cleanup = lambda: None
        return apply
    monkeypatch.setattr(release.release_model_settings, 'prepare', prepare)
    def watchdog(*args):
        armed.write_text(json.dumps({'release_id': 'prepared-candidate'}))
        return 'prepare'
    monkeypatch.setattr(release, 'watchdog_record', watchdog)
    original = release.start
    def start(host, selected, run, receipt):
        assert not armed.exists()
        with sqlite3.connect(store) as db:
            db.execute("UPDATE meta SET value='paios.timeline-store.v3'")
        return original(host, selected, run, receipt)
    monkeypatch.setattr(release, 'start', start)
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='SYNTHETIC_AFTER_SUCCESSFUL_BACKUP'):
        release.switch(stack.host, candidate, lock)
    assert stack.pointers() == ('old', None) and stack.started == ['old']
    assert not armed.exists() and 'release-watchdog' not in active
    with sqlite3.connect(store) as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == 'paios.timeline-store.v3'


@pytest.mark.parametrize('timeline', [None, {'enabled': False}])
def test_disabled_timeline_without_store_can_switch(tmp_path, monkeypatch, timeline):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    config_path = next(Path(m['source']) for m in stack.host.definition(old)['services']['gateway']['volumes']
                       if m['target'] == '/etc/paios/cloud.json')
    config = json.loads(config_path.read_text())
    if timeline is None:
        config.pop('timeline')
    else:
        config['timeline'] = timeline
    config_path.write_text(json.dumps(config))
    store.unlink()
    with stack.host.locked() as lock:
        receipt = release.switch(stack.host, candidate, lock)
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    assert not store.exists() and 'timeline_backup' not in receipt


@pytest.mark.parametrize('timeline', [None, {'enabled': False}])
def test_disabled_timeline_still_blocks_legacy_rollback_when_v3_store_exists(tmp_path, monkeypatch, timeline):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, 'paios.timeline-store.v3')
    config_path = next(Path(m['source']) for m in stack.host.definition(old)['services']['gateway']['volumes']
                       if m['target'] == '/etc/paios/cloud.json')
    config = json.loads(config_path.read_text())
    if timeline is None:
        config.pop('timeline')
    else:
        config['timeline'] = timeline
    config_path.write_text(json.dumps(config))
    watchdog_platform.point(stack.root, 'current', candidate)
    watchdog_platform.point(stack.root, 'previous', old)
    before = stack.pointers()
    with stack.host.locked(), pytest.raises(RuntimeError, match='TIMELINE_FORWARD_ONLY_ROLLBACK_BLOCKED'):
        release.rollback(stack.host, 'emergency')
    assert stack.pointers() == before and stack.started == [] and 'stop' not in stack.events
    with sqlite3.connect(store) as db:
        assert db.execute('SELECT value FROM facts').fetchall() == [('owner fact',)]


def test_disabled_timeline_with_orphan_wal_is_data_loss_not_an_unused_store(tmp_path, monkeypatch):
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch)
    config_path = next(Path(m['source']) for m in stack.host.definition(old)['services']['gateway']['volumes']
                       if m['target'] == '/etc/paios/cloud.json')
    config = json.loads(config_path.read_text()); config['timeline']['enabled'] = False
    config_path.write_text(json.dumps(config))
    store.unlink()
    wal = store.with_name(store.name + '-wal'); wal.write_bytes(b'synthetic orphan WAL evidence')
    with stack.host.locked() as lock, pytest.raises(RuntimeError, match='TIMELINE_SCHEMA_CHECK_FAILED'):
        release.switch(stack.host, candidate, lock)
    assert stack.pointers() == ('old', None) and stack.started == [] and 'stop' not in stack.events
    assert not store.exists() and wal.read_bytes() == b'synthetic orphan WAL evidence'


def test_timeline_probe_reads_and_backs_up_checkpointed_wal_in_readonly_dir(tmp_path, monkeypatch):
    import release_migrations
    stack, old, candidate, store = timeline_stack(tmp_path, monkeypatch, 'paios.timeline-store.v3')
    contract = release_migrations.timeline_contract(candidate)
    with closing(sqlite3.connect(store)) as writer:
        writer.execute('PRAGMA journal_mode=WAL')
        writer.execute("INSERT INTO facts VALUES ('checkpointed WAL fact')")
        writer.commit()
    sidecars = [store.with_name(store.name + suffix) for suffix in ('-wal', '-shm', '-journal')]
    assert store.read_bytes()[18:20] == b'\x02\x02' and not any(p.exists() for p in sidecars)
    backup = tmp_path / 'backup/timeline.sqlite'; backup.parent.mkdir()
    store.chmod(0o400); store.parent.chmod(0o500)
    try:
        assert release_migrations.timeline_observe(stack.host, old, contract) == 'paios.timeline-store.v3'
        assert release_migrations.timeline_observe(
            stack.host, old, contract, backup=backup, expected='paios.timeline-store.v3') == 'paios.timeline-store.v3'
        assert not any(p.exists() for p in sidecars)
    finally:
        store.parent.chmod(0o700); store.chmod(0o600)
    with closing(sqlite3.connect(backup)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] == 'paios.timeline-store.v3'
        assert db.execute('SELECT value FROM facts').fetchall() == [('owner fact',), ('checkpointed WAL fact',)]
    # With -wal present, the same store stays on mode=ro so committed WAL frames are never ignored.
    writer = sqlite3.connect(store)
    writer.execute('PRAGMA wal_autocheckpoint=0')
    writer.execute("INSERT INTO facts VALUES ('active WAL fact')"); writer.commit()
    wal_backup = tmp_path / 'backup/timeline-wal.sqlite'
    try:
        assert sidecars[0].exists()
        store.parent.chmod(0o500)
        assert release_migrations.timeline_observe(
            stack.host, old, contract, backup=wal_backup, expected='paios.timeline-store.v3') == 'paios.timeline-store.v3'
    finally:
        store.parent.chmod(0o700); writer.close()
    with closing(sqlite3.connect(wal_backup)) as db:
        assert db.execute('SELECT value FROM facts').fetchall() == [
            ('owner fact',), ('checkpointed WAL fact',), ('active WAL fact',)]
