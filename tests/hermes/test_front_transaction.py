"""Front recovery uses real switch/files and a synthetic Docker Engine boundary."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import watchdog_platform

RENDER = release.render
CONFIG = '/etc/nginx/conf.d/default.conf'
GUARD = '/etc/paios-roaming/paios_roaming_guard.js'


@pytest.fixture
def stack(tmp_path, monkeypatch):
    root = tmp_path / 'stack'
    old, candidate = root / 'releases/old', root / 'releases/candidate'
    contract = json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']})
    for selected in (old, candidate):
        (selected / '.release').mkdir(parents=True)
        (selected / '.release/env').write_text('')
        (selected / 'deploy/cloud/.build').mkdir(parents=True)
        (selected / 'deploy/cloud/release-contract.json').write_text(contract)
    images = {name: 'sha256:' + 'c' * 64 for name in ('gateway', 'hermes', 'workshop')}
    (candidate / '.release/accepted.json').write_text(json.dumps({'images': images, 'commit': 'c' * 40}))
    config, guard = old / 'deploy/cloud/.build/front.conf', old / 'deploy/cloud/.build/paios_roaming_guard.js'
    before = (b'old config\r\n\xff\x00\n', b'old guard\r\n\xfe\x00\n')
    after = (b'candidate config\n', b'candidate guard\n')
    for path, data in zip((config, guard), before):
        path.write_bytes(data)
    for name, data in zip(('front.conf', 'paios_roaming_guard.js'), after):
        (candidate / 'deploy/cloud/.build' / name).write_bytes(data)
    watchdog_platform.point(root, 'current', old)
    host = release.Host({'root': str(root), 'stage': 'production', 'project': 'test',
                         'profiles': ['production'], 'image_roles': []})
    host.state = tmp_path / 'watchdog'
    host.state.mkdir()
    mounts = [{'Destination': CONFIG, 'Source': str(config)}, {'Destination': GUARD, 'Source': str(guard)}]
    state = SimpleNamespace(root=root, old=old, candidate=candidate, host=host, config=config, guard=guard,
                            before=before, after=after, mounts=mounts, container='front-instance',
                            fail=None, executions={}, calls=[])
    def inspect():
        return {'Id': state.container, 'Mounts': mounts}
    state.inspect = inspect
    def docker(command, **options):
        assert command[:2] in (['docker', 'ps'], ['docker', 'inspect'])
        return SimpleNamespace(stdout=state.container + '\n' if command[1] == 'ps' else json.dumps([inspect()]))
    def engine(path, payload=None):
        state.calls.append((path, payload))
        if path == '/containers/front-instance/json':
            return inspect()
        if path == '/containers/front-instance/exec':
            command = payload['Cmd']
            if state.fail == 'engine':
                raise OSError('synthetic Engine failure')
            execution = str(len(state.executions))
            state.executions[execution] = command
            return {'Id': execution}
        if path.endswith('/start'):
            return None
        if path.startswith('/exec/') and path.endswith('/json'):
            command = state.executions[path.split('/')[2]]
            return {'ExitCode': int((state.fail == 'reload' and command[1:] == ['-s', 'reload'])
                                    or (state.fail == 'invalid' and command[1:] == ['-t', '-q']))}
        raise AssertionError(path)
    monkeypatch.setattr(release.subprocess, 'run', docker)
    monkeypatch.setattr(watchdog_platform, 'engine', engine)
    monkeypatch.setattr(release, 'candidate_env', lambda *args: None)
    monkeypatch.setattr(release, 'render', lambda *args: None)
    monkeypatch.setattr(release, 'watchdog_record', lambda *args: None)
    monkeypatch.setattr(release, 'stop_writers', lambda *args: None)
    monkeypatch.setattr(release, 'start', lambda *args, **kwargs: None)
    monkeypatch.setattr(release.release_checks, 'drain', lambda *args, **kwargs: {'passed': True})
    monkeypatch.setattr(release.release_checks, 'postcheck', lambda *args, **kwargs: {'passed': True})
    monkeypatch.setattr(release.release_compose, 'image_id', lambda ref: ref)
    monkeypatch.setattr(host, 'runner', lambda *args: lambda *args, **kwargs: None)
    monkeypatch.setattr(host, 'definition', lambda *args: {'services': {'postgres': {
        'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'fixture', 'POSTGRES_DB': 'fixture'}}}})
    state.digest = hashlib.sha256(after[0] + b'\0' + after[1]).hexdigest()
    state.record = candidate / '.release/front.json'
    def switch():
        with (tmp_path / 'lock').open('a') as lock:
            return release.switch(host, candidate, lock, state.digest)
    state.switch = switch
    return state


@pytest.mark.parametrize('failure', ['engine', 'reload'])
def test_engine_and_reload_failures_preserve_one_recoverable_exact_preimage(stack, failure):
    stack.fail = failure
    with pytest.raises((OSError, RuntimeError)):
        stack.switch()
    assert stack.record.exists(), 'recovery intent must precede the live writes and Engine calls'
    record = json.loads(stack.record.read_text())
    assert record['candidate_release'] == str(stack.candidate.resolve())
    assert record['container'] == 'front-instance'
    assert record['mount_sources'] == {CONFIG: str(stack.config.resolve()), GUARD: str(stack.guard.resolve())}
    assert record['reviewed_sha256'] == stack.digest
    assert tuple(base64.b64decode(record['preimage'][key]) for key in (CONFIG, GUARD)) == stack.before
    assert record['state'] == 'intent'
    switch = json.loads(next((stack.candidate / '.release').glob('switch-*.json')).read_text())
    assert record['attempt'] == switch['release_id']
    assert (stack.root / 'current').resolve() == stack.old
    stack.fail = None
    assert watchdog_platform.restore_front(stack.candidate, record['attempt'])
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert json.loads(stack.record.read_text())['state'] == 'restored'
    calls = list(stack.calls)
    assert watchdog_platform.restore_front(stack.candidate, record['attempt'])
    assert stack.calls == calls


@pytest.mark.parametrize('failed_file', ['config', 'guard'])
def test_partial_first_or_second_write_has_durable_preimage_and_retryable_recovery(stack, monkeypatch, failed_file):
    write = watchdog_platform.write_front
    fail = True
    inodes = (stack.config.stat().st_ino, stack.guard.stat().st_ino)
    def partial(path, data):
        record = json.loads(stack.record.read_text())
        assert record['state'] == 'intent'
        assert tuple(base64.b64decode(record['preimage'][key]) for key in (CONFIG, GUARD)) == stack.before
        if fail and Path(path) == getattr(stack, failed_file):
            with Path(path).open('r+b') as stream:
                stream.write(data[:3])
            raise OSError('synthetic partial write')
        write(path, data)
    monkeypatch.setattr(watchdog_platform, 'write_front', partial)
    with pytest.raises(OSError, match='synthetic partial write'):
        stack.switch()
    record = json.loads(stack.record.read_text())
    assert record['state'] == 'intent'
    fail = False
    assert watchdog_platform.restore_front(stack.candidate, record['attempt'])
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert (stack.config.stat().st_ino, stack.guard.stat().st_ino) == inodes


def test_intent_publish_failure_never_writes_live_front(stack, monkeypatch):
    def fail(*args):
        raise OSError('synthetic intent publication failure')
    monkeypatch.setattr(release, 'atomic_json', fail)
    with pytest.raises(OSError, match='synthetic intent publication failure'):
        stack.switch()
    assert not stack.record.exists()
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert not stack.calls


def test_death_after_reload_before_success_receipt_keeps_intent_recoverable(stack, monkeypatch):
    publish = release.atomic_json
    def die(path, record):
        if record['state'] == 'installed':
            raise SystemExit('synthetic process death')
        publish(path, record)
    monkeypatch.setattr(release, 'atomic_json', die)
    with pytest.raises(SystemExit, match='synthetic process death'):
        release.front(stack.host, stack.candidate, stack.digest, 'interrupted-attempt')
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    assert json.loads(stack.record.read_text())['state'] == 'intent'
    assert watchdog_platform.restore_front(stack.candidate, 'interrupted-attempt')
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before


def test_success_and_restore_keep_mount_inodes_and_fsync_both_files_before_nginx(stack, monkeypatch):
    inodes = (stack.config.stat().st_ino, stack.guard.stat().st_ino)
    syncs = []
    fsync = os.fsync
    def sync(fd):
        inode = os.fstat(fd).st_ino
        if inode in inodes:
            assert stack.record.exists()
            syncs.append(inode)
        fsync(fd)
    monkeypatch.setattr(watchdog_platform.os, 'fsync', sync)
    engine = watchdog_platform.engine
    def docker(path, payload=None):
        if path.endswith('/exec'):
            assert syncs[-2:] == list(inodes)
        return engine(path, payload)
    monkeypatch.setattr(watchdog_platform, 'engine', docker)
    switched = stack.switch()
    assert json.loads(stack.record.read_text())['state'] == 'committed'
    assert switched['front']['state'] == 'committed'
    assert 'preimage' not in switched['front'], 'only the transaction record stores the exact preimage'
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    assert (stack.config.stat().st_ino, stack.guard.stat().st_ino) == inodes
    reverted = release.rollback(stack.host, 'manual')
    assert reverted['front_restored']
    assert json.loads(stack.record.read_text())['state'] == 'restored'
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert (stack.config.stat().st_ino, stack.guard.stat().st_ino) == inodes
    assert syncs == list(inodes) * 2


@pytest.mark.parametrize('other_candidate', [False, True])
def test_unresolved_intent_refuses_new_attempt_even_when_candidate_now_matches_live(stack, other_candidate):
    stack.fail = 'engine'
    with pytest.raises(OSError):
        release.front(stack.host, stack.candidate, stack.digest, 'unresolved-attempt')
    prior = stack.record.read_bytes()
    selected = stack.candidate
    if other_candidate:
        selected = stack.root / 'releases/another'
        (selected / '.release').mkdir(parents=True)
    stack.fail = None
    with pytest.raises(ValueError, match='^FRONT_RECOVERY_REQUIRED$'):
        release.front(stack.host, selected, stack.digest, 'new-attempt')
    assert stack.record.read_bytes() == prior
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    if other_candidate:
        assert not (selected / '.release/front.json').exists()


@pytest.mark.parametrize('drift', ['attempt', 'candidate', 'container', 'config_mount', 'guard_mount'])
def test_recovery_refuses_stale_identity_and_mount_drift_before_any_write(stack, drift):
    release.front(stack.host, stack.candidate, stack.digest, 'bound-attempt')
    before = stack.config.read_bytes(), stack.guard.read_bytes()
    attempt = 'bound-attempt'
    selected = stack.candidate
    if drift == 'attempt':
        attempt = 'different-attempt'
    elif drift == 'candidate':
        selected = stack.root / 'releases/another'
        (selected / '.release').mkdir(parents=True)
        (selected / '.release/front.json').write_bytes(stack.record.read_bytes())
    elif drift == 'container':
        stack.container = 'replacement-container'
    else:
        replacement = stack.root / 'replacement'
        replacement.write_bytes(b'do not change')
        stack.mounts[0 if drift == 'config_mount' else 1]['Source'] = str(replacement)
    record = stack.record.read_bytes()
    with pytest.raises(ValueError, match='FRONT_(ATTEMPT_MISMATCH|RECOVERY_RECORD_INVALID|MOUNT_BINDING_CHANGED)'):
        watchdog_platform.restore_front(selected, attempt)
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == before
    assert stack.record.read_bytes() == record
    if drift.endswith('_mount'):
        assert replacement.read_bytes() == b'do not change'


def test_review_rejection_cannot_restore_stale_receipt_or_detached_backups(stack):
    stack.record.write_text(json.dumps({'changed': False}))
    for name in ('front-before.conf', 'front-before.js'):
        (stack.candidate / '.release' / name).write_text('stale unbound backup')
    prior = stack.record.read_bytes()
    stack.digest = '0' * 64
    with pytest.raises(ValueError, match='^FRONT_REVIEW_REQUIRED:'):
        stack.switch()
    assert stack.record.read_bytes() == prior
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert not stack.calls


def test_no_change_persists_its_own_attempt_and_ignores_detached_backups(stack):
    for name, content in zip(('front.conf', 'paios_roaming_guard.js'), stack.before):
        (stack.candidate / 'deploy/cloud/.build' / name).write_bytes(content)
    release.front(stack.host, stack.candidate, None, 'first-no-change')
    for name in ('front-before.conf', 'front-before.js'):
        (stack.candidate / '.release' / name).write_text('stale unbound backup')
    result = release.front(stack.host, stack.candidate, None, 'second-no-change')
    record = json.loads(stack.record.read_text())
    assert record['state'] == result['state'] == 'unchanged'
    assert record['attempt'] == 'second-no-change'
    assert not result['changed']
    assert not watchdog_platform.restore_front(stack.candidate, 'second-no-change')
    assert not stack.calls
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before


def test_nginx_validation_failure_restores_bytes_but_keeps_intent_until_reload_can_succeed(stack):
    stack.fail = 'invalid'
    with pytest.raises(RuntimeError, match='^FRONT_CONFIG_INVALID$'):
        stack.switch()
    record = json.loads(stack.record.read_text())
    assert record['state'] == 'intent'
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    stack.fail = None
    assert watchdog_platform.restore_front(stack.candidate, record['attempt'])
    assert json.loads(stack.record.read_text())['state'] == 'restored'


@pytest.mark.parametrize('projection', [False, True])
@pytest.mark.parametrize('changed', [False, True])
def test_stale_watchdog_attempt_cannot_restore_or_switch_pointers(stack, monkeypatch, projection, changed):
    if not changed:
        for name, content in zip(('front.conf', 'paios_roaming_guard.js'), stack.before):
            (stack.candidate / 'deploy/cloud/.build' / name).write_bytes(content)
    stack.switch()
    if projection:
        (stack.candidate / 'deploy/cloud/release-hooks.json').write_text(json.dumps({'rollback_projection': {'service': 'gateway'}}))
    calls = list(stack.calls)
    def forbidden(*args):
        raise AssertionError('stale watchdog must not stop services, project storage or execute Compose')
    monkeypatch.setattr(watchdog_platform.os, 'execvpe', forbidden)
    monkeypatch.setattr(release.release_compose, 'stop_writers', forbidden)
    monkeypatch.setattr(release.release_migrations, 'project_rollback', forbidden)
    platform = watchdog_platform.Platform(stack.root)
    record = {'candidate_release': str(stack.candidate), 'previous_release': str(stack.old),
              'release_id': 'stale-attempt', 'root': str(stack.root)}
    with pytest.raises(ValueError, match='^FRONT_ATTEMPT_MISMATCH$'):
        platform.rollback(record)
    assert (stack.root / 'current').resolve() == stack.candidate
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == (stack.after if changed else stack.before)
    assert stack.calls == calls


@pytest.mark.parametrize('legacy', ['changed_receipt', 'backups_only'])
@pytest.mark.parametrize('consumer', ['manual', 'watchdog'])
def test_unbound_legacy_recovery_refuses_before_front_or_pointer_changes(stack, monkeypatch, legacy, consumer):
    switched = stack.switch()
    (stack.candidate / 'deploy/cloud/release-hooks.json').write_text(json.dumps({'rollback_projection': {'service': 'gateway'}}))
    if legacy == 'changed_receipt':
        stack.record.write_text(json.dumps({'changed': True, 'sha256': stack.digest, 'container': stack.container}))
    else:
        stack.record.unlink()
    for name in ('front-before.conf', 'front-before.js'):
        (stack.candidate / '.release' / name).write_bytes(b'unbound legacy backup')
    calls = list(stack.calls)
    def forbidden(*args):
        raise AssertionError('unbound legacy recovery must not stop services, project storage or execute Compose')
    monkeypatch.setattr(watchdog_platform.os, 'execvpe', forbidden)
    monkeypatch.setattr(release, 'stop_writers', forbidden)
    monkeypatch.setattr(release.release_compose, 'stop_writers', forbidden)
    monkeypatch.setattr(release.release_migrations, 'project_rollback', forbidden)
    with pytest.raises(ValueError, match='^FRONT_RECOVERY_RECORD_REQUIRED$'):
        if consumer == 'manual':
            release.rollback(stack.host, 'manual')
        else:
            watchdog_platform.Platform(stack.root).rollback({
                'candidate_release': str(stack.candidate), 'previous_release': str(stack.old),
                'release_id': switched['release_id'], 'root': str(stack.root)})
    assert (stack.root / 'current').resolve() == stack.candidate
    assert (stack.root / 'previous').resolve() == stack.old
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    assert stack.calls == calls


def test_same_second_retry_after_recovery_has_a_distinct_attempt(stack, monkeypatch):
    instant = release.now()
    monkeypatch.setattr(release, 'now', lambda: instant)
    first = stack.switch()
    release.rollback(stack.host, 'manual')
    second = stack.switch()
    assert first['release_id'] != second['release_id']
    assert json.loads(stack.record.read_text())['attempt'] == second['release_id']


@pytest.mark.parametrize('alias', ['direct', 'symlink', 'hardlink'])
def test_renderer_refuses_live_bind_source_alias_before_config_only_process(stack, alias):
    selected = stack.old
    if alias != 'direct':
        selected = stack.candidate
        output = selected / 'deploy/cloud/.build/front.conf'
        output.unlink()
        if alias == 'symlink':
            output.symlink_to(stack.config)
        else:
            os.link(stack.config, output)
    with pytest.raises(ValueError, match='^FRONT_RENDER_LIVE_BIND:'):
        RENDER(stack.host, selected)
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.before
    assert not stack.record.exists()
