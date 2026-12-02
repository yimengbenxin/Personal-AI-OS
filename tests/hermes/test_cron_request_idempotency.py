"""One explicit build request owns one durable native job, including create replays."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Event
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parents[2] / 'integrations/hermes'))
from personal_aios import cron
from native_tool_fixture import register_cron


@pytest.fixture
def isolated_cron(tmp_path, monkeypatch):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    monkeypatch.delenv('PAIOS_STAGE', raising=False)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    token = set_hermes_home_override(tmp_path)
    try:
        yield tmp_path
    finally:
        reset_hermes_home_override(token)


def test_five_native_build_creates_from_one_owner_request_replay_one_job(isolated_cron):
    from cron.jobs import get_job, list_jobs, pause_job
    # The P3 trace used these five distinct names/calls with this same request reference.
    names = ['构建查快递技能 parcel-tracking', '重建查快递技能 parcel-tracking（走 skills_hub）',
             '修复并重发 parcel-track（代码围栏+实测记录）', 'parcel-track v1.1：剥离代码围栏',
             'parcel-track v1.1：代码围栏修复 + 发布（build→test→promote）']
    request = 'd:82f72fcd89288fbc3c91eeba2c0d56642d063f2770a3449bb895af825c45f80e'
    owner = {'principal_id': 'fixture-owner', 'device_id': 'fixture-phone',
             'allow_owner_mutation': True, 'allow_reasoning_create': True,
             'origin_processed_event_id': request, 'build_input_ref': request}
    handlers = {}
    def register(name, toolset, schema, handler, **kwargs):
        handlers[name] = handler
        return True
    ctx = SimpleNamespace(register_tool=register, register_platform=lambda *a, **kw: None,
                          register_platform_handler=lambda *a, **kw: None)
    register_cron(ctx, SimpleNamespace(_request=lambda path, body: owner))
    def create(index):
        return json.loads(handlers['cronjob_manage'](
            {'action': 'create', 'build': True, 'schedule': 'in 1m', 'name': names[index],
             'prompt': names[index], 'create_key': 'untrusted-model-key'},
            session_id=f'delegate-{index}', tool_call_id=f'create-{index}'))
    results = [create(i) for i in range(5)]
    assert all(result['success'] for result in results), results
    assert len(list_jobs(include_disabled=True)) == 1
    job_id = results[0]['job_id']
    assert {result['job_id'] for result in results} == {job_id}
    first = get_job(job_id)
    assert first['name'] == first['prompt'] == names[0]
    assert first['next_run_at'] == results[-1]['next_run_at']
    pause_job(job_id, reason='Owner cancelled the original task')
    assert create(4)['job_id'] == job_id
    assert get_job(job_id)['state'] == 'paused'
    owner.update(build_input_ref='d:next-explicit-request', origin_processed_event_id='d:next-explicit-request')
    assert create(0)['job_id'] != job_id
    owner.update(principal_id='another-owner')
    assert create(0)['job_id'] not in {job_id, results[-1]['job_id']}
    assert len(list_jobs(include_disabled=True)) == 3


def test_native_create_request_key_is_atomic_and_survives_process_restart(isolated_cron):
    from cron.jobs import create_job, list_jobs
    def create(index):
        return create_job(prompt=f'attempt {index}', schedule='in 1m', create_key='owner-request')['id']
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        ids = list(pool.map(create, range(5)))
    assert len(set(ids)) == len(list_jobs(include_disabled=True)) == 1
    command = ('import json; from cron.jobs import create_job; '
               'print(json.dumps(create_job(prompt="after restart", schedule="in 2m", '
               'create_key="owner-request")))')
    replay = json.loads(subprocess.check_output([sys.executable, '-c', command], env=os.environ, text=True))
    assert replay['id'] == ids[0]
    assert replay['prompt'] != 'after restart'
    assert len(list_jobs(include_disabled=True)) == 1


def _watch_tool(owner, state=None):
    handlers = {}
    if state is None:
        state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    ctx = SimpleNamespace(register_tool=lambda name, toolset, schema, handler, **kw:
                          (handlers.update({name: handler}) or True),
                          register_platform=lambda *a, **kw: None,
                          register_platform_handler=lambda *a, **kw: None)
    def request(path, body):
        if path.endswith('schedule-watch-import'):
            state['imported'].setdefault((body['principal_id'], body['origin_processed_event_id'], body['definition_key']), body['job_id'])
            return {'status': 'registered'}
        if path.endswith('schedule-watch-deletion'):
            if len(json.dumps(body).encode()) > 8192:
                raise ValueError('platform request exceeds budget')
            key = (owner['principal_id'], body['create_key'])
            if body['operation'] == 'delete':
                state['deleted'].add(key)
                if body.get('origin_processed_event_id'):
                    state['legacy'].add((owner['principal_id'], body['origin_processed_event_id'], body['definition_key']))
            if body['operation'] == 'register':
                assert state['created'].setdefault(key, body['job_id']) == body['job_id']
            origins = [(owner['principal_id'], origin, body.get('definition_key'))
                       for origin in owner.get('lineage', [owner.get('origin_processed_event_id')])]
            job_id = state['created'].get(key) or next((state['imported'][item] for item in origins if item in state['imported']), None)
            return {'deleted': key in state['deleted'] or any(item in state['legacy'] for item in origins),
                    **({'job_id': job_id} if job_id else {})}
        return owner
    register_cron(ctx, SimpleNamespace(_request=request))
    return handlers['paios_schedule']


def _watch_args(message='first definition', paused=False):
    return {'action': 'create', 'schedule': 'every 1m', 'paused': paused, 'name': message,
            'standing_watch': {'query_tool': 'fixture_query', 'query_args': {}, 'status_field': 'status',
                               'from_status': 'pending', 'to_status': 'arrived', 'message': message}}


def test_watch_concurrent_replays_keep_one_definition_and_owner_pause(isolated_cron):
    from cron.jobs import get_job, list_jobs, pause_job
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'owner-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    tool = _watch_tool(owner)
    def create(index):
        args = {**_watch_args(), 'name': f'attempt {index}', 'prompt': f'attempt {index}'}
        return json.loads(tool(args, session_id=f'child-{index}'))
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(create, range(5)))
    assert all(row['success'] for row in results), results
    assert len({row['job_id'] for row in results}) == len(list_jobs(include_disabled=True)) == 1
    job_id = results[0]['job_id']
    first = get_job(job_id)
    assert first['standing_watch']['definition']['message'] == 'first definition'
    assert first['name'] == first['prompt']
    assert json.loads(tool(_watch_args('another wording')))['job_id'] == job_id
    pause_job(job_id, reason='owner paused')
    assert create(9)['job_id'] == job_id
    assert get_job(job_id)['standing_watch'] == first['standing_watch']
    assert get_job(job_id)['paused_reason'] == 'owner paused'
    assert get_job(job_id)['enabled'] is False
    owner['request_key'] = 'another-request'
    assert create(10)['job_id'] != job_id


def test_deleted_watch_is_not_recreated_by_the_original_request(isolated_cron):
    from cron.jobs import list_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    tool = _watch_tool(owner)
    args = _watch_args()
    args['standing_watch']['query_args'] = {'description': 'x' * 9000}
    original = json.loads(tool(args))
    assert original['success']
    owner['request_key'] = 'delete-request'
    assert json.loads(tool({'action': 'remove', 'job_id': original['job_id']}))['success']
    owner['request_key'] = 'create-request'
    assert not json.loads(tool(args))['success']
    assert not list_jobs(include_disabled=True)
    owner['request_key'] = 'new-request'
    assert json.loads(tool(args))['success']


def test_watch_deletion_intent_survives_failed_remove_and_plugin_restart(isolated_cron, monkeypatch):
    import tools.cronjob_tools as native
    from cron.jobs import list_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    handler = native._cronjob_handler
    def interrupt(args, **kwargs):
        if args['action'] == 'remove':
            raise OSError('fixture interruption before removal')
        return handler(args, **kwargs)
    monkeypatch.setattr(native, '_cronjob_handler', interrupt)
    tool = _watch_tool(owner, state)
    original = json.loads(tool(_watch_args()))
    owner['request_key'] = 'delete-request'
    with pytest.raises(OSError, match='fixture interruption'):
        tool({'action': 'remove', 'job_id': original['job_id']})
    monkeypatch.setattr(native, '_cronjob_handler', handler)
    tool = _watch_tool(owner, state)
    owner['request_key'] = 'create-request'
    assert not json.loads(tool(_watch_args()))['success']
    assert len(list_jobs(include_disabled=True)) == 1
    owner['request_key'] = 'delete-request'
    assert json.loads(tool({'action': 'remove', 'job_id': original['job_id']}))['success']
    assert not list_jobs(include_disabled=True)


def test_native_cli_removal_does_not_revive_original_watch(isolated_cron):
    from cron.jobs import list_jobs, remove_job
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    tool = _watch_tool(owner)
    job = json.loads(tool(_watch_args()))
    assert remove_job(job['job_id'])
    assert not json.loads(tool(_watch_args()))['success']
    assert not list_jobs(include_disabled=True)
    owner['request_key'] = 'new-request'
    assert json.loads(tool(_watch_args()))['success']


def test_legacy_watch_deleted_after_upgrade_does_not_revive(isolated_cron):
    from cron.jobs import list_jobs, save_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'origin_processed_event_id': 'original-event', 'allow_owner_mutation': True, 'allow_reasoning_create': True}
    state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    tool = _watch_tool(owner, state)
    job = json.loads(tool(_watch_args()))
    rows = list_jobs(include_disabled=True)
    rows[0].pop('create_key')
    save_jobs(rows)
    state['created'].clear()
    owner.update(request_key='delete-request', origin_processed_event_id='delete-event')
    assert json.loads(tool({'action': 'remove', 'job_id': job['job_id']}))['success']
    owner.update(request_key='create-request', origin_processed_event_id='original-event')
    assert not json.loads(tool(_watch_args()))['success']
    assert not list_jobs(include_disabled=True)
    owner.update(request_key='new-request', origin_processed_event_id='new-event')
    assert json.loads(tool(_watch_args()))['success']


def test_upgrade_registers_existing_watch_before_native_cli_removal(isolated_cron):
    from cron.jobs import list_jobs, remove_job, save_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'origin_processed_event_id': 'original-event', 'allow_owner_mutation': True, 'allow_reasoning_create': True}
    state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    job = json.loads(_watch_tool(owner, state)(_watch_args()))
    rows = list_jobs(include_disabled=True)
    rows[0].pop('create_key')
    save_jobs(rows)
    state['created'].clear()
    tool = _watch_tool(owner, state)
    replay = json.loads(tool(_watch_args()))
    assert replay['job_id'] == job['job_id']
    assert replay['schedule'] == job['schedule']
    assert replay.get('gateway_running') == job.get('gateway_running')
    assert len(list_jobs(include_disabled=True)) == 1
    assert remove_job(job['job_id'])
    assert not json.loads(tool(_watch_args()))['success']
    assert not list_jobs(include_disabled=True)
    owner.update(request_key='new-request', origin_processed_event_id='new-event')
    assert json.loads(tool(_watch_args()))['success']


def test_upgrade_reuses_existing_keyed_watch_when_a_legacy_duplicate_exists(isolated_cron):
    from cron.jobs import list_jobs, save_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'origin_processed_event_id': 'original-event', 'allow_owner_mutation': True, 'allow_reasoning_create': True}
    state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    tool = _watch_tool(owner, state)
    old = json.loads(tool(_watch_args()))
    rows = list_jobs(include_disabled=True)
    rows[0].pop('create_key')
    save_jobs(rows)
    state['created'].clear()
    duplicate = json.loads(tool(_watch_args()))
    assert duplicate['job_id'] != old['job_id']
    state['created'].clear()
    replay = json.loads(_watch_tool(owner, state)(_watch_args()))
    assert replay['job_id'] == duplicate['job_id']
    assert len(list_jobs(include_disabled=True)) == 2


def test_watch_delete_serializes_against_original_request_replay(isolated_cron, monkeypatch):
    import tools.cronjob_tools as native
    from cron.jobs import list_jobs
    entered, release = Event(), Event()
    handler = native._cronjob_handler
    def paused_remove(args, **kwargs):
        if args['action'] == 'remove':
            entered.set()
            assert release.wait(10)
        return handler(args, **kwargs)
    monkeypatch.setattr(native, '_cronjob_handler', paused_remove)
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'create-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    state = {'deleted': set(), 'created': {}, 'legacy': set(), 'imported': {}}
    create = _watch_tool(owner, state)
    remove = _watch_tool({**owner, 'request_key': 'delete-request'}, state)
    job = json.loads(create(_watch_args()))
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        removing = pool.submit(remove, {'action': 'remove', 'job_id': job['job_id']})
        try:
            assert entered.wait(10)
            replay = pool.submit(create, _watch_args())
        finally:
            release.set()
        assert json.loads(removing.result(timeout=10))['success']
        assert not json.loads(replay.result(timeout=10))['success']
    assert not list_jobs(include_disabled=True)


def test_two_distinct_watches_from_one_owner_request_are_independent(isolated_cron):
    from cron.jobs import get_job, list_jobs
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'owner-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    tool = _watch_tool(owner)
    first = _watch_args()
    second = _watch_args('second parcel arrived')
    second['standing_watch']['query_args'] = {'tracking_id': 'parcel-two'}
    one, two = [json.loads(tool(args)) for args in [first, second]]
    assert one['success'] and two['success'] and one['job_id'] != two['job_id']
    # JSON member order is not part of the normalized effect identity.
    reordered = {**first, 'standing_watch': dict(reversed(list(first['standing_watch'].items())))}
    assert json.loads(tool(reordered))['job_id'] == one['job_id']
    assert json.loads(tool(second))['job_id'] == two['job_id']
    assert len(list_jobs(include_disabled=True)) == 2
    assert get_job(one['job_id'])['standing_watch']['definition'] == first['standing_watch']
    assert get_job(two['job_id'])['standing_watch']['definition'] == second['standing_watch']


def test_owner_pause_racing_watch_initialization_survives_replay(isolated_cron, monkeypatch):
    import cron.jobs as jobs
    entered, release, pausing = Event(), Event(), Event()
    update = jobs.update_job
    def initialize(job_id, changes):
        if 'standing_watch' in changes:
            entered.set()
            assert release.wait(10)
        return update(job_id, changes)
    monkeypatch.setattr(jobs, 'update_job', initialize)
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'owner-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    tool = _watch_tool(owner)
    def pause():
        pausing.set()
        return jobs.pause_job(jobs.list_jobs(include_disabled=True)[0]['id'], reason='owner won pause')
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        created = pool.submit(tool, _watch_args())
        try:
            assert entered.wait(10)
            paused = pool.submit(pause)
            assert pausing.wait(10)
        finally:
            release.set()
        result = json.loads(created.result(timeout=10))
        assert paused.result(timeout=10)['enabled'] is False
    replay = json.loads(tool({**_watch_args(), 'name': 'later name'}))
    saved = jobs.get_job(result['job_id'])
    assert replay['job_id'] == result['job_id'] and saved['enabled'] is False
    assert saved['paused_reason'] == 'owner won pause'
    assert saved['standing_watch']['definition']['message'] == 'first definition'


@pytest.mark.parametrize('boundary', ['before_initialization', 'after_initialization'])
@pytest.mark.parametrize('owner_paused', [False, True])
@pytest.mark.parametrize('initial_paused', [False, True])
def test_watch_restart_consumes_only_first_persisted_intent(isolated_cron, monkeypatch,
                                                          boundary, owner_paused, initial_paused):
    import cron.jobs as jobs
    from cron.jobs import get_job, list_jobs, pause_job
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'request_key': 'owner-request',
             'allow_owner_mutation': True, 'allow_reasoning_create': True}
    update = jobs.update_job
    def crash(job_id, changes):
        if 'standing_watch' not in changes:
            return update(job_id, changes)
        if boundary == 'after_initialization':
            update(job_id, changes)
        raise RuntimeError('fixture process stopped')
    monkeypatch.setattr(jobs, 'update_job', crash)
    tool = _watch_tool(owner)
    with pytest.raises(RuntimeError, match='fixture process stopped'):
        tool(_watch_args(paused=initial_paused))
    job_id = list_jobs(include_disabled=True)[0]['id']
    if boundary == 'before_initialization':
        saved = get_job(job_id)
        assert saved['enabled'] is False and 'standing_watch' not in saved
    if owner_paused:
        pause_job(job_id, reason='owner paused during restart')
    monkeypatch.setattr(jobs, 'update_job', update)
    # Re-register as a fresh adapter, then replay the same effect with changed scheduling arguments.
    replay_args = {**_watch_args(paused=not initial_paused), 'name': 'later name', 'schedule': 'every 2m'}
    replay = json.loads(_watch_tool(owner)(replay_args))
    assert replay['success'] and replay['job_id'] == job_id
    saved = get_job(job_id)
    assert saved['name'] == saved['standing_watch']['definition']['message'] == 'first definition'
    assert saved['enabled'] is (not initial_paused and not owner_paused)
    assert saved['deliver'] == saved['failure_deliver']
    assert jobs.is_job_runnable(saved) is saved['enabled']
    if owner_paused:
        assert saved['paused_reason'] == 'owner paused during restart'


def test_selfcheck_build_origin_comes_from_platform_not_tool_parameters(isolated_cron, monkeypatch):
    from cron.jobs import get_job
    ids = {'session_id': 'session', 'task_id': 'task-a', 'turn_id': 'turn-a',
           'tool_call_id': 'call-a', 'api_request_id': 'request-a'}
    context = {'run_id': 'run-a', 'session_id': 'session', 'tool_call_id': 'call-a'}
    origin = {'kind': 'system_selfcheck', 'principal_id': 'owner', 'device_id': 'phone',
              'origin_processed_event_id': 'd:owner', 'failed_card': 'failed:0',
              'title': 'Read weather', 'evidence_ref': {'tool': 'session_search', 'session_id': 'failed'}}
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'allow_owner_mutation': True,
             'allow_reasoning_create': True, 'origin_processed_event_id': 'd:owner',
             'build_input_ref': 'd:owner', 'build_origin': origin}
    gateway_calls, owner_calls, handlers = [], [], {}
    from integrations.hermes import yimi_call_context as yimi_gateway
    monkeypatch.setattr(yimi_gateway, 'current_call', lambda call=None: dict(ids))
    def gateway_request(path, body, **kwargs):
        gateway_calls.append((path, body))
        return {'context': dict(context), 'origin': origin}
    def request(path, body):
        owner_calls.append((path, body))
        return owner
    ctx = SimpleNamespace(register_tool=lambda name, toolset, schema, handler, **kw: (handlers.update({name: handler}) or True),
                          register_platform=lambda *a, **kw: None, register_platform_handler=lambda *a, **kw: None)
    cron.register(ctx, SimpleNamespace(_gateway_request=gateway_request, _request=request))
    forged = {'id': 'forged', 'evidence_ref': {'secret': 'never authoritative'}}
    result = json.loads(handlers['cronjob_manage']({'action': 'create', 'build': True,
        'schedule': 'in 1m', 'name': 'Repair observed failure', 'prompt': 'diagnose',
        'build_origin': forged, 'self_check': forged}, session_id='session'))
    assert result['success'], result
    assert gateway_calls == [('tool-context', ids)]
    assert owner_calls == [('/internal/hermes/schedule-context', {'context': context}),
                           ('/internal/hermes/reminders-changed', {'principal_id': 'owner'})]
    assert cron.job_owner(get_job(result['job_id']))['build_origin'] == origin


def test_admitted_selfcheck_origin_keeps_failed_child_identity_in_build_job(isolated_cron, monkeypatch):
    from cron.jobs import get_job
    marker = {'source': 'delegate', 'id': 'failed-child:1'}
    origin = {'kind': 'system_selfcheck', 'principal_id': 'owner', 'device_id': 'phone',
              'origin_processed_event_id': 'd:owner', 'failed_card': marker['id'],
              'title': 'Read weather', 'evidence_ref': {'tool': 'session_search',
                                                        'session_id': 'actual-failed-session'}}
    ids = {'session_id': 'owner-session', 'task_id': 'task-a', 'turn_id': 'turn-a',
           'tool_call_id': 'call-a', 'api_request_id': 'request-a'}
    context = {'run_id': 'run-owner', 'session_id': 'owner-session', 'tool_call_id': 'call-a'}
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'allow_owner_mutation': True,
             'allow_reasoning_create': True, 'origin_processed_event_id': 'd:owner',
             'build_input_ref': 'd:owner', 'build_origin': origin}
    gateway_calls, owner_calls, handlers = [], [], {}
    from integrations.hermes import yimi_call_context as yimi_gateway
    monkeypatch.setattr(yimi_gateway, 'current_call', lambda call=None: dict(ids))
    def gateway_request(path, body, **kwargs):
        gateway_calls.append((path, body))
        return {'context': dict(context), 'origin': origin}
    def request(path, body):
        owner_calls.append((path, body))
        return owner
    ctx = SimpleNamespace(register_tool=lambda name, toolset, schema, handler, **kw: (handlers.update({name: handler}) or True),
                          register_platform=lambda *a, **kw: None, register_platform_handler=lambda *a, **kw: None)
    cron.register(ctx, SimpleNamespace(_gateway_request=gateway_request, _request=request))
    result = json.loads(handlers['cronjob_manage']({'action': 'create', 'build': True,
        'schedule': 'in 1m', 'name': 'Repair failed child', 'prompt': 'diagnose'}, session_id='owner-session'))
    assert result['success'], result
    assert gateway_calls == [('tool-context', ids)]
    assert owner_calls == [('/internal/hermes/schedule-context', {'context': context}),
                           ('/internal/hermes/reminders-changed', {'principal_id': 'owner'})]
    assert cron.job_owner(get_job(result['job_id']))['build_origin'] == origin


def test_build_schedule_creates_job_without_remote_builder(isolated_cron, monkeypatch):
    from cron.jobs import get_job, list_jobs
    monkeypatch.delenv('PAIOS_BUILDER_URL', raising=False)
    owner = {'principal_id': 'owner', 'device_id': 'phone', 'allow_owner_mutation': True,
             'allow_reasoning_create': True, 'origin_processed_event_id': 'd:owner-script',
             'build_input_ref': 'd:owner-script'}
    handlers = {}
    ctx = SimpleNamespace(register_tool=lambda name, toolset, schema, handler, **kw: (handlers.update({name: handler}) or True),
                          register_platform=lambda *a, **kw: None, register_platform_handler=lambda *a, **kw: None)
    register_cron(ctx, SimpleNamespace(_request=lambda path, body: owner))
    created = json.loads(handlers['paios_schedule'](
        {'action': 'create', 'build': True, 'schedule': 'in 1m', 'name': 'Fix local script', 'prompt': 'Fix script bug'},
        session_id='delegate-local', tool_call_id='create-local'))
    assert created['success'], created
    assert len(list_jobs(include_disabled=True)) == 1
    assert cron.job_owner(get_job(created['job_id']))['build_input_ref'] == 'd:owner-script'
