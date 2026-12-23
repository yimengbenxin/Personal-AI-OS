"""Faults and process death at both real symlink writes must never restart the captured old release."""
import argparse
import json
import multiprocessing
import os

import pytest

from test_release import IMAGE, Stack, owner_hold_file, point, release, release_build
from test_front_transaction import stack as front_stack
import watchdog_platform


def fail_pointer(monkeypatch, pointer, after_rename, *, persistent=False, crash=False):
    original, fsync = watchdog_platform.point, os.fsync
    hits = []
    def fault(root, name, target):
        if name != pointer or hits and not persistent:
            return original(root, name, target)
        hits.append(name)
        def fail():
            if crash:
                os._exit(88)
            raise OSError('injected pointer I/O failure')
        if not after_rename:
            fail()
        # point() has renamed the link when it syncs this directory.
        def directory_sync(fd):
            if os.fstat(fd).st_ino == root.stat().st_ino:
                fail()
            return fsync(fd)
        with monkeypatch.context() as scoped:
            scoped.setattr(os, 'fsync', directory_sync)
            original(root, name, target)
    monkeypatch.setattr(release, 'point', fault)
    monkeypatch.setattr(watchdog_platform, 'point', fault)
    return hits


@pytest.mark.parametrize('pointer', ['current', 'previous'])
@pytest.mark.parametrize('after_rename', [False, True])
@pytest.mark.parametrize('hold', [False, True])
def test_switch_completes_the_forward_pair_after_a_single_pointer_failure(tmp_path, monkeypatch, pointer, after_rename, hold):
    stack = Stack(tmp_path, monkeypatch)
    hits = fail_pointer(monkeypatch, pointer, after_rename)
    with (tmp_path / 'lock').open('a') as lock:
        receipt = release.switch(stack.host, stack.root / 'releases/cand', lock,
                                 owner_authorization=owner_hold_file(tmp_path) if hold else None)
    assert hits == [pointer] and stack.pointers() == ('cand', 'old')
    assert stack.started == ['cand'] and 'immediate_rollback' not in receipt


def test_pointer_root_alias_and_canonical_release_paths_share_one_relative_link_base(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    alias = tmp_path / 'aliases/deep/host-alias'
    alias.parent.mkdir(parents=True)
    alias.symlink_to(stack.root, target_is_directory=True)
    stack.host.root = alias
    with (tmp_path / 'lock').open('a') as lock:
        release.switch(stack.host, stack.host.release('cand'), lock)
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']


def switch_again(stack):
    host = release.Host(stack.host.config)
    host.state = stack.host.state
    args = argparse.Namespace(release='cand', accepted=None, front_sha=None, copy_secrets=False,
                              no_auto_rollback=False, owner_authorization=None)
    release.cmd_switch(host, args)


def crash_switch(tmp_path, pointer, after_rename):
    with pytest.MonkeyPatch.context() as monkeypatch:
        stack = Stack(tmp_path, monkeypatch, existing=True)
        if pointer:
            fail_pointer(monkeypatch, pointer, after_rename, crash=True)
        else:
            monkeypatch.setattr(release, 'start', lambda *args, **kwargs: os._exit(88))
        with stack.host.locked() as lock:
            release.switch(stack.host, stack.root / 'releases/cand', lock)
    os._exit(89)


@pytest.mark.parametrize('after_rename', [False, True])
@pytest.mark.parametrize('hold', [False, True])
def test_persistent_pointer_failure_stops_then_a_fresh_entry_resumes_forward(tmp_path, monkeypatch, after_rename, hold):
    stack = Stack(tmp_path, monkeypatch)
    with monkeypatch.context() as scoped:
        fail_pointer(scoped, 'previous', after_rename, persistent=True)
        with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_UNRESOLVED'):
            release.switch(stack.host, stack.root / 'releases/cand', lock,
                           owner_authorization=owner_hold_file(tmp_path) if hold else None)
    assert stack.started == [] and 'arm' not in stack.events
    intent = json.loads((stack.root / '.release-pointers.json').read_text())
    assert intent['before'] == [str(stack.root / 'releases/old'), None]
    assert intent['after'] == [str(stack.root / 'releases/cand'), str(stack.root / 'releases/old')]
    switch_again(stack)
    done = json.loads((stack.root / '.release-pointers.json').read_text())
    assert done['generation'] == intent['generation'] and done['state'] == 'done'
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    assert ('prepare' in stack.events) is not hold and ('arm' in stack.events) is not hold


@pytest.mark.parametrize('pointer', ['current', 'previous'])
@pytest.mark.parametrize('after_rename', [False, True])
def test_process_death_resumes_the_same_generation_on_a_fresh_locked_entry(tmp_path, monkeypatch, pointer, after_rename):
    stack = Stack(tmp_path, monkeypatch)
    process = multiprocessing.get_context('spawn').Process(target=crash_switch, args=(tmp_path, pointer, after_rename))
    process.start()
    process.join()
    assert process.exitcode == 88
    intent = json.loads((stack.root / '.release-pointers.json').read_text())
    switch_again(stack)
    done = json.loads((stack.root / '.release-pointers.json').read_text())
    assert done['generation'] == intent['generation'] and done['state'] == 'done'
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    receipt = json.loads((stack.root / 'releases/cand/.release' / f"switch-{intent['generation']}.json").read_text())
    assert receipt['release_id'] == intent['generation'] and receipt['finished_at']


def test_a_pending_generation_cannot_overwrite_a_newer_pointer_pair(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    with monkeypatch.context() as scoped:
        fail_pointer(scoped, 'previous', False, persistent=True)
        with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_UNRESOLVED'):
            release.switch(stack.host, stack.root / 'releases/cand', lock)
    newer = stack.root / 'releases/newer'
    newer.mkdir()
    point(stack.root, 'current', newer)
    point(stack.root, 'previous', stack.root / 'releases/cand')
    with pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_CONFLICT'):
        switch_again(stack)
    assert stack.pointers() == ('newer', 'cand') and stack.started == []
    with pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_PENDING'):
        with stack.host.locked():
            pytest.fail('unrelated mutation must wait for resolution')


def stage_inputs(stack, tmp_path):
    cand = stack.root / 'releases/cand'
    for name, value in [('build', {'commit': 'c' * 40, 'images': {r: {'id': IMAGE[r]} for r in IMAGE}}),
                        ('source', {'commit': 'c' * 40}),
                        ('suites', {'passed': True, 'images': {r: IMAGE[r] for r in ('gateway', 'hermes')}})]:
        release_build.write(cand / f'.release/{name}.json', value)
    settings = tmp_path / 'settings.json'
    settings.write_text(json.dumps({'lock': str(tmp_path / 'snap.lock'), 'evidence': str(tmp_path)}))
    stack.host.config['snapshot_settings'] = str(settings)
    snapshot = tmp_path / 'snapshot-20261020T000000Z.age'
    snapshot.with_suffix('.json').write_text(json.dumps({'regression_passed': True, 'snapshot': snapshot.name,
                                                        'window_hours': 0, 'candidate_images': IMAGE}))
    return cand, snapshot


def test_stage_uses_the_same_forward_pair_compensation(tmp_path, monkeypatch):
    import staging_snapshot_restore
    stack = Stack(tmp_path, monkeypatch)
    cand, snapshot = stage_inputs(stack, tmp_path)
    monkeypatch.setattr(staging_snapshot_restore, 'restore', lambda *args, **kwargs: None)
    fail_pointer(monkeypatch, 'previous', True)
    assert release.stage(stack.host, cand, snapshot, None)['commit'] == 'c' * 40
    assert stack.pointers() == ('cand', 'old')


def test_stage_can_resume_a_pending_pair_without_losing_the_original_previous(tmp_path, monkeypatch):
    import staging_snapshot_restore
    stack = Stack(tmp_path, monkeypatch)
    cand, snapshot = stage_inputs(stack, tmp_path)
    monkeypatch.setattr(staging_snapshot_restore, 'restore', lambda *args, **kwargs: None)
    with monkeypatch.context() as scoped:
        fail_pointer(scoped, 'previous', False, persistent=True)
        with pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_UNRESOLVED'):
            release.stage(stack.host, cand, snapshot, None)
    assert stack.started == []
    release.cmd_stage(stack.host, argparse.Namespace(release='cand', snapshot=str(snapshot)))
    assert stack.pointers() == ('cand', 'old')


def test_failed_stage_restores_the_exact_pair_including_absent_previous(tmp_path, monkeypatch):
    import staging_snapshot_restore
    stack = Stack(tmp_path, monkeypatch)
    cand, snapshot = stage_inputs(stack, tmp_path)
    def reject(*args, **kwargs):
        raise RuntimeError('fixture staging regression')
    monkeypatch.setattr(staging_snapshot_restore, 'restore', reject)
    with pytest.raises(RuntimeError, match='fixture staging regression'):
        release.stage(stack.host, cand, snapshot, None)
    assert stack.pointers() == ('old', None)


def test_completed_stage_can_be_checked_again_without_rotating_previous_to_current(tmp_path, monkeypatch):
    import staging_snapshot_restore
    stack = Stack(tmp_path, monkeypatch)
    cand, snapshot = stage_inputs(stack, tmp_path)
    monkeypatch.setattr(staging_snapshot_restore, 'restore', lambda *args, **kwargs: None)
    release.stage(stack.host, cand, snapshot, None)
    release.stage(stack.host, cand, snapshot, None)
    assert stack.pointers() == ('cand', 'old')


def test_recovery_service_failure_stops_with_a_typed_reason_and_keeps_its_intent(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    with monkeypatch.context() as scoped:
        fail_pointer(scoped, 'previous', False, persistent=True)
        with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_UNRESOLVED'):
            release.switch(stack.host, stack.root / 'releases/cand', lock)
    def reject(host, target, run, receipt, before_services=None, migrate=False):
        assert target.name == 'cand'
        raise RuntimeError('fixture candidate unavailable')
    monkeypatch.setattr(release, 'start', reject)
    with pytest.raises(RuntimeError, match='RELEASE_POINTER_SERVICES_UNRESOLVED') as failure:
        switch_again(stack)
    assert str(failure.value.__cause__) == 'fixture candidate unavailable'
    assert stack.pointers() == ('cand', 'old') and stack.started == []
    assert json.loads((stack.root / '.release-pointers.json').read_text())['state'] == 'services'


def test_process_death_after_pointer_completion_still_resumes_candidate_startup(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    process = multiprocessing.get_context('spawn').Process(target=crash_switch, args=(tmp_path, None, False))
    process.start()
    process.join()
    assert process.exitcode == 88
    intent = json.loads((stack.root / '.release-pointers.json').read_text())
    assert intent['state'] == 'services' and stack.pointers() == ('cand', 'old')
    switch_again(stack)
    assert stack.started == ['cand'] and stack.pointers() == ('cand', 'old')
    assert json.loads((stack.root / '.release-pointers.json').read_text())['generation'] == intent['generation']


def test_forward_recovery_commits_the_same_front_attempt_without_restoring_old_bytes(front_stack, monkeypatch):
    stack = front_stack
    with monkeypatch.context() as scoped:
        fail_pointer(scoped, 'previous', True, persistent=True)
        with pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_UNRESOLVED'):
            stack.switch()
    installed = json.loads(stack.record.read_text())
    assert installed['state'] == 'installed'
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    receipt = stack.switch()
    committed = json.loads(stack.record.read_text())
    assert committed['state'] == 'committed' and committed['attempt'] == installed['attempt'] == receipt['release_id']
    assert (stack.config.read_bytes(), stack.guard.read_bytes()) == stack.after
    assert (stack.root / 'current').resolve() == stack.candidate
    assert (stack.root / 'previous').resolve() == stack.old


def test_explicit_rollback_completes_its_requested_pair_after_a_pointer_failure(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    point(stack.root, 'previous', stack.root / 'releases/cand')
    fail_pointer(monkeypatch, 'previous', True)
    release.rollback(stack.host, 'fixture explicit request')
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
