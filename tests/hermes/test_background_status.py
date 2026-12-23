"""Current work comes from owner admissions, independently of chat history or cron completion."""
import importlib.util
import json
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace

import pytest

SOURCE = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/self_tools.py'
spec = importlib.util.spec_from_file_location('background_plugin.self_tools', SOURCE)
self_tools = importlib.util.module_from_spec(spec)
spec.loader.exec_module(self_tools)
IDS = {'session_id': 'new-continuity', 'task_id': 'native-task', 'turn_id': 'native-turn',
       'tool_call_id': 'native-call', 'api_request_id': 'native-attempt'}


@pytest.fixture
def harness(monkeypatch):
    state = SimpleNamespace(allowed=True, platform=False, calls=[], tools={}, jobs=[], ids=dict(IDS))
    def module(name, **values):
        value = ModuleType(name)
        value.__dict__.update(values)
        monkeypatch.setitem(sys.modules, name, value)
    monkeypatch.syspath_prepend(str(SOURCE.parents[2]))
    from integrations.hermes import yimi_call_context as yimi_gateway
    def current_call(*_args, **_kwargs):
        if not all(state.ids.values()):
            raise RuntimeError('native_tool_context_required')
        return dict(state.ids)
    monkeypatch.setattr(yimi_gateway, 'current_call', current_call)
    from integrations.hermes.personal_aios import call_context
    monkeypatch.setitem(sys.modules, 'background_plugin.call_context', call_context)
    module('tools.approval_context', _approval_tool_call_id=SimpleNamespace(get=lambda: 'call'))
    module('cron', __path__=[])
    module('cron.jobs', list_jobs=lambda **kwargs: state.jobs)
    # job_owner is the production destination decoder, not a second ownership map.
    owner_spec = importlib.util.spec_from_file_location('background_cron', SOURCE.with_name('cron.py'))
    cron = importlib.util.module_from_spec(owner_spec)
    owner_spec.loader.exec_module(cron)
    module('background_plugin', __path__=[])
    monkeypatch.setitem(sys.modules, 'background_plugin.cron', cron)
    state.target = cron.target
    def request(path, body):
        state.calls.append((path, body))
        if path.endswith('schedule-context'):
            return {'principal_id': 'owner', 'allow_owner_mutation': state.allowed,
                    'platform_scheduled_tasks': state.platform}
        if path.endswith('paios_scheduled_task'):
            if isinstance(state.schedule, Exception):
                raise state.schedule
            return state.schedule
        if state.failure:
            raise RuntimeError('admission unavailable')
        return {'tasks': [{'run_id': 'original-run', 'session_id': 'other-continuity', 'state': 'running', 'request': {'text': 'still working'}}], 'pending_amendments': []}
    state.failure = False
    def register_tool(name, toolset, schema, handler):
        state.tools[name] = handler
        return name
    def gateway_request(operation, body):
        state.calls.append((operation, body))
        assert operation == 'tool-context'
        return {'context': {'run_id': 'probe-run', 'session_id': body['session_id'],
                            'tool_call_id': body['tool_call_id']}, 'scope': 'owner',
                'grant_toolsets': [], 'is_child': False}
    provider = SimpleNamespace(_request=request, _gateway_request=gateway_request)
    self_tools.register(SimpleNamespace(register_hook=lambda *args: None, register_tool=register_tool), provider)
    return state


def test_new_continuity_observes_running_run_even_when_cron_completed(harness):
    harness.jobs = [{'id': 'trigger', 'name': 'dispatch', 'state': 'completed', 'enabled': False,
                     'deliver': harness.target({'principal_id': 'owner'})},
                    {'id': 'private', 'name': 'other', 'state': 'scheduled',
                     'deliver': harness.target({'principal_id': 'other'})}]
    result = json.loads(harness.tools['paios_background_status']({}, session_id='new-continuity'))
    assert result['active_runs'][0]['run_id'] == 'original-run'
    assert result['active_runs'][0]['state'] == 'running'
    assert [job['id'] for job in result['scheduled_jobs']] == ['trigger']
    # 11-10: reusing the outer call id made every call a 409 (EXECUTION_IDENTITY_CONFLICT); the nested call has its own.
    nested = harness.calls[-1][1]
    assert nested['args'] == {'action': 'list'} and nested['context']['session_id'] == IDS['session_id']
    assert nested['context']['tool_call_id'] not in ('', IDS['tool_call_id'])


def test_status_requires_platform_owner_admission(harness):
    harness.allowed = False
    with pytest.raises(ValueError):
        harness.tools['paios_background_status']({}, session_id='new-continuity')
    assert not any(path.endswith('paios_task_amend') for path, _ in harness.calls)


def test_unavailable_current_work_never_returns_success_zero(harness):
    harness.failure = True
    with pytest.raises(RuntimeError, match='admission unavailable'):
        harness.tools['paios_background_status']({}, session_id='new-continuity')


@pytest.mark.parametrize('missing', ['session_id', 'tool_call_id'])
def test_status_never_queries_without_native_binding(harness, missing):
    harness.ids[missing] = ''
    with pytest.raises(RuntimeError, match='native_tool_context_required'):
        harness.tools['paios_background_status']({}, session_id='' if missing == 'session_id' else 'new-continuity')
    assert harness.calls == []


def test_cron_failure_does_not_turn_running_work_into_success_zero(harness, monkeypatch):
    def unavailable(**kwargs):
        raise RuntimeError('cron unavailable')
    monkeypatch.setattr(sys.modules['cron.jobs'], 'list_jobs', unavailable)
    with pytest.raises(RuntimeError, match='cron unavailable'):
        harness.tools['paios_background_status']({}, session_id='new-continuity')


def test_platform_and_native_jobs_share_status_but_not_call_identity(harness):
    harness.platform = True
    harness.jobs = [{'id': 'watch', 'deliver': harness.target({'principal_id': 'owner'})}]
    harness.schedule = {'tasks': [{'id': 'review', 'title': None, 'prompt': 'a' * 50,
                                   'state': 'completed', 'enabled': False, 'next_fire_at': None}]}
    result = json.loads(harness.tools['paios_background_status']({}))
    native, platform = result['scheduled_jobs']
    assert native['id'] == 'watch' and result['active_runs'][0]['run_id'] == 'original-run'
    assert platform == {'source': 'platform', 'id': 'review', 'name': 'a' * 40,
                        'state': 'completed', 'enabled': False, 'next_run_at': None}
    path, body = harness.calls[-1]
    assert path == '/internal/hermes/tools/paios_scheduled_task'
    assert body['args'] == {'action': 'list', 'include_completed': True}
    calls = [request['tool_call_id'] for op, request in harness.calls if op == 'tool-context']
    assert len({IDS['tool_call_id'], *calls}) == 3 and body['context']['tool_call_id'] == calls[-1]


@pytest.mark.parametrize('response,error,message', [
    ({}, ValueError, 'SCHEDULE_STATUS_UNAVAILABLE'),
    ({'tasks': 'unknown'}, ValueError, 'SCHEDULE_STATUS_UNAVAILABLE'),
    (RuntimeError('scheduler unavailable'), RuntimeError, 'scheduler unavailable'),
])
def test_platform_status_failure_cannot_report_complete(harness, response, error, message):
    harness.platform, harness.schedule = True, response
    with pytest.raises(error, match=message):
        harness.tools['paios_background_status']({})
