"""The real release lifecycle with a recorded Compose boundary; fictional, content-free receipts only."""
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import release_build
import release_checks
from watchdog_platform import point
from watchdog_platform import Platform


@pytest.fixture
def stack(tmp_path, monkeypatch):
    calls = []
    host = release.Host({'root': str(tmp_path), 'stage': 'production', 'project': 'fictional', 'profiles': ['production']})
    host.state = tmp_path / 'state'
    host.state.mkdir()
    for name in ('old', 'candidate'):
        state = host.releases / name / '.release'
        state.mkdir(parents=True)
        (state / 'env').write_text('')
    old, candidate = host.releases / 'old', host.releases / 'candidate'
    contract_text = json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']})
    (candidate / 'deploy/cloud').mkdir(parents=True)
    (candidate / 'deploy/cloud/release-hooks.json').write_bytes((ROOT / 'deploy/cloud/release-hooks.json').read_bytes())
    for target in (old, candidate):
        build = target / 'deploy/cloud/.build'
        build.mkdir(parents=True, exist_ok=True)
        (build / 'production.json').write_text('{}')  # legacy lifecycle fixture, without records activation
        (target / 'deploy/cloud/release-contract.json').write_text(contract_text)
    point(tmp_path, 'current', old)
    images = {role: 'sha256:' + str(index) * 64 for index, role in enumerate(('gateway', 'hermes', 'workshop', 'watchdog'), 1)}
    release_build.write(candidate / '.release/accepted.json', {'commit': 'a' * 40, 'images': images})
    definition = {'services': {
        'postgres': {'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'fixture', 'POSTGRES_DB': 'fixture'}},
        'gateway': {'image': images['gateway']},
        'hermes': {'image': images['hermes'], 'depends_on': {'gateway': {}}, 'volumes': [{'type': 'volume', 'source': 'legacy', 'target': '/opt/data'}]},
        'workshop': {'image': images['workshop']},
        'workshop-link': {'image': images['workshop']}}, 'volumes': {'legacy': {'name': 'fictional-old-home'}}}
    monkeypatch.setattr(host, 'definition', lambda target: definition)
    state = SimpleNamespace(host=host, calls=calls, old=old, candidate=candidate, fail_import=False, fail_projection=False, projection_status='projected')

    def runner(target):
        def run(args, **options):
            calls.append((target.name, args, host.release('current').name))
            result = {}
            if 'mac-product-provision.ts' in ' '.join(args):
                result = {'core_profile': {'status': 'completed', 'assertions': ['digest-id'], 'entries': 1, 'replayed': False}}
                if target == candidate and state.fail_import:
                    result = {'core_profile': {'status': 'failed', 'partial_import': {'assertions': ['digest-id'], 'checkpoint_written': False}}}
                    raise subprocess.CalledProcessError(1, args, output=json.dumps(result).encode())
            elif 'core-profile-release.ts' in ' '.join(args):
                result = {'status': state.projection_status, 'files': [], 'assertions': []}
                if state.fail_projection:
                    raise subprocess.CalledProcessError(1, args, output=b'{"status":"failed","code":"CORE_PROFILE_RELEASE_FAILED"}')
            return SimpleNamespace(stdout=json.dumps(result).encode())
        return run
    monkeypatch.setattr(host, 'runner', runner)
    monkeypatch.setattr(release_build, 'image_id', lambda image: image)
    monkeypatch.setattr(release.release_compose, 'image_id', lambda image: image)
    monkeypatch.setattr(release, 'candidate_env', lambda *a: None)
    monkeypatch.setattr(release, 'render', lambda *a: None)
    monkeypatch.setattr(release, 'front', lambda *a: {'changed': False})
    monkeypatch.setattr(release, 'watchdog_record', lambda *a: None)
    monkeypatch.setattr(release_checks, 'drain', lambda *a, **k: {'passed': True})
    monkeypatch.setattr(release_checks, 'wait_health', lambda *a: {'gateway_healthy': True})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *a: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'postcheck', lambda *a, **k: {'passed': True})
    return state


def matching(calls, fragment):
    return [index for index, (_, args, _) in enumerate(calls) if fragment in ' '.join(args)]


def test_switch_migrates_with_candidate_after_stop_and_flip_before_either_writer_starts(stack, tmp_path):
    with (tmp_path / 'lock').open('a') as lock:
        receipt = release.switch(stack.host, stack.candidate, lock)
    migration = matching(stack.calls, 'mac-product-provision.ts')[0]
    assert matching(stack.calls, 'stop -t 120 gateway hermes workshop workshop-link')[0] < migration
    assert stack.calls[migration][0::2] == ('candidate', 'candidate')
    assert migration < matching(stack.calls, 'up -d --no-deps --no-build --pull never gateway')[0]
    assert migration < matching(stack.calls, '--wait hermes')[0]
    assert receipt['migration']['core_profile']['assertions'] == ['digest-id']
    assert not matching(stack.calls, 'core-profile-release.ts')


@pytest.mark.parametrize('projection_status', ['projected', 'preserved'])
def test_import_failure_keeps_partial_evidence_and_projects_before_immediate_old_start(stack, tmp_path, projection_status):
    stack.projection_status = projection_status
    stack.fail_import = True
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(subprocess.CalledProcessError):
        release.switch(stack.host, stack.candidate, lock)
    assert stack.host.release('current') == stack.old
    projected = matching(stack.calls, 'core-profile-release.ts')[0]
    assert stack.calls[projected][0::2] == ('candidate', 'candidate')
    assert 'fictional-old-home:/opt/paios-rollback-native:rw' in stack.calls[projected][1]
    assert stack.calls[projected][1][stack.calls[projected][1].index('--user') + 1] == '0:0'
    assert len(matching(stack.calls, 'mac-product-provision.ts')) == 1
    assert projected < next(i for i, (name, args, _) in enumerate(stack.calls) if name == 'old' and args[0] == 'up' and 'gateway' in args)
    receipt = json.loads(next((stack.candidate / '.release').glob('switch-*.json')).read_text())
    assert receipt['migration']['core_profile']['partial_import']['assertions'] == ['digest-id']
    assert receipt['immediate_rollback']['memory_projection']['status'] == projection_status
    assert receipt['immediate_rollback']['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}
    assert any(name == 'old' and args[0] == 'up' and 'hermes' in args for name, args, _ in stack.calls)


def test_manual_rollback_uses_newer_projection_and_older_start_and_skips_releases_without_declaration(stack):
    stack.host.flip(stack.candidate)
    receipt = release.rollback(stack.host, 'manual')
    assert receipt['memory_projection']['status'] == 'projected'
    assert receipt['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}
    assert not matching(stack.calls, 'mac-product-provision.ts')
    assert matching(stack.calls, 'core-profile-release.ts')[0] < next(
        i for i, (name, args, _) in enumerate(stack.calls) if name == 'old' and args[0] == 'up' and 'gateway' in args)
    stack.calls.clear()
    release.rollback(stack.host, 'manual')
    assert not matching(stack.calls, 'core-profile-release.ts')


def test_projection_failure_keeps_pointers_and_old_writers_stopped_and_persists_switch_failure(stack, tmp_path):
    stack.fail_import = stack.fail_projection = True
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(subprocess.CalledProcessError):
        release.switch(stack.host, stack.candidate, lock)
    assert stack.host.release('current') == stack.candidate
    assert not any(name == 'old' and args[0] == 'up' for name, args, _ in stack.calls)
    receipt = json.loads(next((stack.candidate / '.release').glob('switch-*.json')).read_text())
    assert receipt['migration']['core_profile']['partial_import']['assertions'] == ['digest-id']
    assert receipt['immediate_rollback']['memory_projection']['status'] == 'failed'
    assert (stack.candidate / '.release/rollback-failed.json').exists()


def test_pre_flip_failure_restarts_old_without_projection_or_candidate_import(stack, tmp_path, monkeypatch):
    stop = release.stop_writers
    def interrupted(host, run):
        stop(host, run)
        raise RuntimeError('FICTIONAL_STOP_FAILED')
    monkeypatch.setattr(release, 'stop_writers', interrupted)
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='FICTIONAL_STOP_FAILED'):
        release.switch(stack.host, stack.candidate, lock)
    assert stack.host.release('current') == stack.old
    assert not matching(stack.calls, 'core-profile-release.ts')
    assert all(name == 'old' for name, args, _ in stack.calls if 'mac-product-provision.ts' in ' '.join(args))


@pytest.mark.parametrize('fails', [False, True])
def test_watchdog_stops_writers_and_uses_the_same_declared_projection_before_any_pointer_swap(stack, tmp_path, monkeypatch, fails):
    stack.host.flip(stack.candidate)
    calls, executed = [], []
    def compose(command, **options):
        calls.append(command)
        assert stack.host.release('current') == stack.candidate
        if 'config' in command:
            return SimpleNamespace(stdout=json.dumps(stack.host.definition(stack.old)))
        if 'core-profile-release.ts' in ' '.join(command):
            assert 'fictional-old-home:/opt/paios-rollback-native:rw' in command
            assert command[command.index('--env-file') + 1] == str(stack.candidate / '.release/env')
            if fails:
                raise subprocess.CalledProcessError(1, command, output=b'{"status":"failed","code":"CORE_PROFILE_RELEASE_FAILED"}')
        return SimpleNamespace(stdout=b'{"status":"projected"}')
    monkeypatch.setattr(release.subprocess, 'run', compose)
    monkeypatch.setattr(release.os, 'execvpe', lambda *args: executed.append(args))
    prepared = stack.old / '.release/prepared.json'
    prepared.write_text(json.dumps(stack.host.definition(stack.old)))
    record = {'root': str(tmp_path), 'candidate_release': str(stack.candidate), 'previous_release': str(stack.old),
              'release_id': 'watchdog-memory', 'project': 'fictional', 'profile': 'production', 'profiles': ['production', 'edge-forward'],
              'previous_compose': str(prepared),
              'services': [{'service': name} for name in ('gateway', 'hermes', 'workshop', 'workshop-link')]}
    (tmp_path / 'release.json').write_text(json.dumps(record))
    platform = Platform(tmp_path)
    with (tmp_path / 'lock').open('a') as lock:
        platform.lock = lock
        if fails:
            with pytest.raises(subprocess.CalledProcessError):
                platform.rollback(record)
        else:
            platform.rollback(record)
    assert matching([('', command, '') for command in calls], 'stop -t 120 gateway hermes workshop workshop-link')[0] < matching(
        [('', command, '') for command in calls], 'core-profile-release.ts')[0]
    assert not matching([('', command, '') for command in calls], 'stop frpc')
    assert stack.host.release('current') == (stack.candidate if fails else stack.old)
    assert len(executed) == (0 if fails else 1)
    result = json.loads((stack.candidate / '.release/watchdog-memory-projection.json').read_text())
    assert result['memory_projection']['status'] == ('failed' if fails else 'projected')


def test_v1_to_v2_switch_and_manual_rollback_allow_direct_rollback(stack, tmp_path, monkeypatch):
    v2_contract = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())
    v1_contract = {
        'schema': 'paios.release-contract.v1', 'forward_only': True, 'direct_rollback': False,
        'background_admission_fence': 'required',
        'background_admission_unfenced_base': '33ffe51f9add1c99864001a1795196da6b710d0c',
        'task_watchdog': 'required',
        'service_roles': v2_contract['service_roles'],
        'required_capability_packages': ['messaging', 'phone', 'wechat-mac', 'meeting-assistant', 'ts-delivery', 'yimi'],
        'store_backup': {'relative_path': 'central-storage/timeline/timeline.sqlite',
                         'schema': 'paios.timeline-store.v3', 'target_schema': 'paios.timeline-store.v3',
                         'migration_schemas': ['paios.timeline-store.v1', 'paios.timeline-store.v2']},
    }
    (stack.old / 'deploy/cloud/release-contract.json').write_text(json.dumps(v1_contract))
    (stack.candidate / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_contract))
    (stack.old / '.release/accepted.json').write_text(json.dumps({'commit': '2' * 40}))
    packages = v2_contract['required_capability_packages']
    (stack.candidate / 'deploy/cloud/.build/production.json').write_text(json.dumps({
        'session_folding': False, 'desktop': {'enabled': True},
        'capability_packages': {'enabled': packages, 'gateway': packages},
    }))
    (stack.old / 'deploy/cloud/.build/production.json').write_text(json.dumps({
        'session_folding': False, 'desktop': {'enabled': True},
        'capability_packages': {'enabled': packages, 'gateway': packages},
    }))
    definition = stack.host.definition(stack.old)
    definition['services']['task-watchdog'] = {'image': definition['services']['gateway']['image']}
    monkeypatch.setattr(release.release_migrations, 'timeline_transition', lambda *a: None)
    monkeypatch.setattr(release_checks, 'capabilities', lambda *a: {'passed': True})
    monkeypatch.setattr(release_checks, 'task_watchdog', lambda *a: {'passed': True})
    expected = {'crossed': [], 'reverted': [], 'rollback_blocked': False, 'required_source_commit': None}
    assert release.release_migrations.boundary_transition(stack.old, stack.candidate, '2' * 40) == expected
    assert release.release_migrations.boundary_transition(stack.candidate, stack.old, '3' * 40) == expected
    with (tmp_path / 'lock').open('a') as lock:
        receipt = release.switch(stack.host, stack.candidate, lock)
    assert 'direct_rollback_blocked' not in receipt
    assert stack.host.release('current') == stack.candidate
    release.rollback(stack.host, 'manual')
    assert stack.host.release('current') == stack.old


def test_boundary_crossing_blocks_rollback_and_expires_on_next_hotfix(stack, tmp_path):
    base_sha = '2' * 40
    roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    v2_gen0 = {'schema': 'paios.release-contract.v2', 'generation': 0, 'boundaries': [], 'service_roles': roles}
    v2_gen1 = {
        'schema': 'paios.release-contract.v2', 'generation': 1, 'service_roles': roles,
        'boundaries': [{'id': 'care-v2', 'at': 1, 'why': 'Care schema requires reconciliation',
                        'blocks_direct_rollback': True, 'requires_source_commit': base_sha}],
    }
    empty = tmp_path / 'no-contract'; empty.mkdir()
    (stack.old / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_gen0))
    (stack.candidate / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_gen1))
    allowed = {'crossed': [], 'reverted': [], 'rollback_blocked': False, 'required_source_commit': None}
    assert release.release_migrations.boundary_transition(stack.old, stack.old, None) == allowed
    assert release.release_migrations.boundary_transition(empty, stack.old, None) == allowed

    for commit in (None, '1' * 40):
        if commit is not None:
            (stack.old / '.release/accepted.json').write_text(json.dumps({'commit': commit}))
        with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match=r'^RELEASE_BOUNDARY_SOURCE_REQUIRED: care-v2$'):
            release.switch(stack.host, stack.candidate, lock)
    assert stack.calls == [] and stack.host.release('current') == stack.old

    (stack.old / '.release/accepted.json').write_text(json.dumps({'commit': base_sha}))
    assert release.release_migrations.boundary_transition(stack.old, stack.candidate, base_sha) == {
        'crossed': ['care-v2'], 'reverted': [], 'rollback_blocked': True, 'required_source_commit': base_sha,
    }
    with (tmp_path / 'lock').open('a') as lock:
        receipt = release.switch(stack.host, stack.candidate, lock)
    assert receipt['direct_rollback_blocked'] is True
    assert receipt['watchdog'] == 'disabled_by_effects'
    assert stack.host.release('current') == stack.candidate

    stack.calls.clear()
    with pytest.raises(RuntimeError, match=r'^DIRECT_ROLLBACK_REQUIRES_RECONCILIATION$'):
        release.rollback(stack.host, 'manual')
    with pytest.raises(RuntimeError, match=r'^DIRECT_ROLLBACK_REQUIRES_RECONCILIATION$'):
        release.release_migrations.boundary_transition(stack.candidate, empty, None)
    assert stack.calls == [] and stack.host.release('current') == stack.candidate

    # Next hotfix at the same generation: boundary has expired, so switch and rollback both proceed.
    hotfix = stack.host.releases / 'hotfix'
    for sub in ('.release', 'deploy/cloud/.build'):
        (hotfix / sub).mkdir(parents=True)
    (hotfix / '.release/env').write_text('')
    (hotfix / 'deploy/cloud/.build/production.json').write_text('{}')
    (hotfix / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_gen1))
    images = json.loads((stack.candidate / '.release/accepted.json').read_text())['images']
    release_build.write(hotfix / '.release/accepted.json', {'commit': 'd' * 40, 'images': images})
    with (tmp_path / 'lock').open('a') as lock:
        next_receipt = release.switch(stack.host, hotfix, lock)
    assert 'direct_rollback_blocked' not in next_receipt
    assert stack.host.release('current') == hotfix
    release.rollback(stack.host, 'manual')
    assert stack.host.release('current') == stack.candidate


def test_failed_blocking_boundary_switch_keeps_candidate_without_restarting_old(stack, tmp_path):
    roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    v2_gen0 = {'schema': 'paios.release-contract.v2', 'generation': 0, 'boundaries': [], 'service_roles': roles}
    v2_gen1 = {
        'schema': 'paios.release-contract.v2', 'generation': 1, 'service_roles': roles,
        'boundaries': [{'id': 'care-v2', 'at': 1, 'why': 'Care schema requires reconciliation',
                        'blocks_direct_rollback': True, 'requires_source_commit': None}],
    }
    (stack.old / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_gen0))
    (stack.candidate / 'deploy/cloud/release-contract.json').write_text(json.dumps(v2_gen1))
    stack.fail_import = True
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(subprocess.CalledProcessError):
        release.switch(stack.host, stack.candidate, lock)
    assert stack.host.release('current') == stack.candidate
    assert not any(name == 'old' and args[0] == 'up' for name, args, _ in stack.calls)
    receipt = json.loads(next((stack.candidate / '.release').glob('switch-*.json')).read_text())
    assert receipt['direct_rollback_blocked'] is True
    assert receipt['watchdog'] == 'disabled_by_effects'
    assert receipt['immediate_rollback'] == {'skipped': 'DIRECT_ROLLBACK_REQUIRES_RECONCILIATION'}
