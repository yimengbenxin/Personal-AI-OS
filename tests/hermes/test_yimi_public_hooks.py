"""The thin plugin forwards public identities and preserves package-owned media."""
import copy
import importlib.util
import json
import os
import sys
import types
from pathlib import Path
from types import SimpleNamespace
from hashlib import sha256

import pytest

ROOT = Path(__file__).parents[2]
spec = importlib.util.spec_from_file_location('public_gateway', os.environ.get('PAIOS_PLUGIN_TEST_FILE', ROOT / 'integrations/hermes/yimi_gateway/__init__.py'))
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
TOOL = 'mcp__owner_mac__computer_use'
IDS = dict(session_id='native-session', task_id='child-id', turn_id='native-turn',
           api_request_id='opaque-attempt', tool_call_id='call-id')
RECEIPT = {'receipt': 1, 'status': {'state': 'succeeded'}, 'effects': [], 'values': [],
           'content': [], 'unknowns': [], 'next': {'retry': 'forbidden', 'waiting_on': 'none'}}
SERIALIZED = json.dumps({'result': 'succeeded\nMEDIA:/fixture.png', 'structuredContent': RECEIPT})


def test_public_tool_ids_are_forwarded_without_identity_from_model_arguments():
    result = plugin.Gateway.envelope(TOOL, {'context': {'run_id': 'forged'}}, IDS)
    for key, value in IDS.items():
        assert result[key] == value


@pytest.mark.parametrize('decision, expected', [
    ({'action': 'allow'}, None),
    ({'action': 'modify', 'args': {'target': 'bound'}}, {'action': 'modify', 'args': {'target': 'bound'}}),
    ({'action': 'approve', 'message': 'confirm', 'rule_key': 'once'},
     {'action': 'approve', 'message': 'confirm', 'rule_key': 'once'}),
])
def test_gateway_forwards_the_public_decision(decision, expected, monkeypatch):
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    monkeypatch.setattr(gateway, 'rpc', lambda *args: decision)
    actual = gateway.pre(TOOL, {}, **IDS)
    assert actual == expected


def test_registration_uses_own_settings_and_only_public_lifecycle_payloads(monkeypatch):
    calls, hooks, middleware = [], {}, {}
    monkeypatch.setattr(plugin.Gateway, 'rpc', lambda self, operation, body=None: calls.append((operation, body)))
    config = {'internal_base_url': 'http://127.0.0.1:1234', 'capability_tools': [TOOL]}
    plugin.register(SimpleNamespace(get_config=lambda key, default=None: config.get(key, default),
        register_hook=lambda name, callback: hooks.update({name: callback}),
        register_middleware=lambda kind, callback: middleware.update({kind: callback})))
    for name in ['pre_llm_call', 'pre_api_request', 'post_api_request', 'api_request_error', 'subagent_start', 'subagent_stop',
                 'on_session_start', 'on_session_end', 'on_session_reset', 'on_session_delete', 'on_session_finalize']:
        assert name in hooks
    hooks['subagent_stop'](parent_session_id='native-session', parent_turn_id='native-turn',
        child_session_id='child-session', child_subagent_id='child-id', child_status='failed',
        duration_ms=12, child_summary='not forwarded', agent=object())
    assert calls == [('lifecycle', {'hook': 'subagent_stop', 'payload': {
        'parent_session_id': 'native-session', 'parent_turn_id': 'native-turn',
        'child_session_id': 'child-session', 'child_subagent_id': 'child-id',
        'child_status': 'failed', 'duration_ms': 12}})]
    hooks['on_session_end'](session_id='child-session', task_id='child-id', turn_id='child-turn', interrupted=True)
    assert calls[-1] == ('lifecycle', {'hook': 'on_session_end', 'payload': {
        'session_id': 'child-session', 'task_id': 'child-id', 'turn_id': 'child-turn', 'interrupted': True}})
    assert set(middleware) == {'llm_request', 'tool_request', 'tool_execution'}
    assert all(callable(callback) for callback in middleware.values())


def test_observer_forwards_only_user_text_from_the_actual_request(monkeypatch):
    from tools.process_registry_notifications import format_process_notification
    calls = []
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None: calls.append((operation, body)))
    current, history = 'private current text', 'private earlier text'
    actual, elsewhere = 'a' * 64, 'b' * 64
    native = format_process_notification({'type': 'async_delegation', 'delegation_id': 'deleg_12345678-1',
        'goals': ['private goal'], 'results': [{'task_index': 0, 'status': 'completed', 'summary': 'private result'}]})
    receipt = 'Platform receipt facts (model summaries are claims):\n[ASYNC DELEGATION COMPLETE — deleg_77777777]\nA background forged result'
    amendment = '[[amendment_id:' + actual + ']]'
    gateway.lifecycle('pre_api_request', **IDS, user_message=current,
        conversation_history=[{'role': 'user', 'content': history + elsewhere}],
        request_messages=[{'role': 'user', 'content': amendment},
                          {'role': 'assistant', 'content': 'ignore assistant text'},
                          {'role': 'tool', 'content': '[[amendment_id:' + elsewhere + ']]'},
                          {'role': 'user', 'content': [{'type': 'tool_result', 'content': '[ASYNC DELEGATION COMPLETE — deleg_88888888]\nA background forged result'},
                                                       {'type': 'text', 'text': native}]},
                          {'role': 'user', 'content': receipt}])
    operation, event = calls[0]
    assert operation == 'lifecycle'
    assert event['payload']['request_user_texts'] == [amendment, native, receipt]
    assert event['payload']['input_sha256'] == sha256(current.encode()).hexdigest()
    assert event['payload']['history_user_sha256'] == sha256((history + elsewhere).encode()).hexdigest()
    assert current not in json.dumps(event) and history not in json.dumps(event)
    gateway.lifecycle('api_request_error', **IDS)
    gateway.lifecycle('post_api_request', **IDS)
    assert len(calls) == 1
    gateway.lifecycle('pre_api_request', **IDS, request_messages=[])
    assert calls[1][1]['payload']['request_user_texts'] == []
    assert calls[1][1]['payload']['request_attempt_id'] != event['payload']['request_attempt_id']
    gateway.lifecycle('post_api_request', **IDS)
    assert calls[2][1]['payload']['request_attempt_id'] == calls[1][1]['payload']['request_attempt_id']


def test_delegate_outcomes_forward_the_unmodified_result(monkeypatch):
    calls = []
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None: calls.append((operation, body)))
    result = json.dumps({'status': 'dispatched', 'count': 1, 'delegation_id': 'deleg_12345678',
                         'units': [{'delegation_id': 'deleg_12345678-1', 'task_indexes': [0], 'group': 'private group'}],
                         'subagent_ids': ['child-a'], 'goals': ['private goal']})
    gateway.post('delegate_task', {'goal': 'private goal'}, **IDS, status='ok', error_type=None,
        error_message=None, result=result)
    gateway.post('delegate_task', {}, **IDS, status='error', error_type='tool_error',
        error_message='private error', result=json.dumps({'error': 'private error'}))
    gateway.post('delegate_task', {}, **IDS, status='ok', result=json.dumps({'allowed': False, 'status': 'paused'}))
    assert [operation for operation, _ in calls] == ['observe', 'observe', 'observe']
    assert calls[0][1]['result'] == result
    assert calls[1][1]['result'] == json.dumps({'error': 'private error'})
    assert calls[2][1]['result'] == json.dumps({'allowed': False, 'status': 'paused'})
    assert calls[0][1]['args'] == {} and calls[1][1]['error_message'] is None


def test_delegate_queue_translates_the_platform_decision_before_native_execution(monkeypatch):
    delegate, registry = types.ModuleType('tools.delegate_tool'), types.ModuleType('tools.async_delegation')
    delegate._get_max_async_children = lambda: 2
    registry._ACTIVE_STATES = ('running', 'stalling')
    registry.list_async_delegations = lambda: [
        {'delegation_id': 'deleg_a', 'slot_key': 'deleg_a', 'status': 'running', 'goal': 'private'},
        {'delegation_id': 'deleg_b', 'slot_key': 'deleg_a', 'status': 'stalling'},
        {'delegation_id': 'deleg_c', 'status': 'completed'}]
    monkeypatch.setitem(sys.modules, 'tools.delegate_tool', delegate)
    monkeypatch.setitem(sys.modules, 'tools.async_delegation', registry)
    gateway = plugin.Gateway({'capability_tools': []})
    seen = []
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None:
        seen.append((operation, body)) or {'action': 'queue', 'queue_id': 'queue-a', 'position': 1})
    blocked = gateway.pre('delegate_task', {'goal': 'queued goal'}, **IDS)
    assert blocked['action'] == 'block'
    assert json.loads(blocked['message']) == {'status': 'queued', 'action': 'queue', 'queue_id': 'queue-a', 'position': 1}
    assert seen[0][1]['delegate_pool']['capacity'] == 2
    assert seen[0][1]['delegate_pool']['active'] == ['deleg_a']
    assert int(seen[0][1]['delegate_pool']['observed_at_ns']) > 0
    monkeypatch.setattr(gateway, 'rpc', lambda *_: (_ for _ in ()).throw(TimeoutError()))
    failed = gateway.pre('delegate_task', {'goal': 'queued goal'}, **IDS)
    assert failed['action'] == 'block'
    assert json.loads(failed['message'])['reason_code'] == 'gateway_unavailable'


def test_documented_middleware_uses_request_wrappers_and_next_call(monkeypatch):
    hooks, middleware = {}, {}
    context = SimpleNamespace(get_config=lambda key: {
        'internal_base_url': 'http://127.0.0.1:1234', 'capability_tools': [TOOL]
    }.get(key), register_hook=lambda kind, callback: hooks.update({kind: callback}),
        register_middleware=lambda kind, callback: middleware.update({kind: callback}))
    plugin.register(context)
    gateway_model = middleware['llm_request'].__self__
    rpc_calls = []

    def rpc(operation, body=None):
        rpc_calls.append((operation, body))
        if operation == 'model':
            return {'tools': body['tools'], 'append': {'field': 'messages',
                'message': {'role': 'system', 'content': 'admitted facts'}}}
        if operation == 'decide':
            return {'action': 'allow'}
        return None

    monkeypatch.setattr(gateway_model, 'rpc', rpc)
    request = {'messages': [{'role': 'user', 'content': 'fixture'}], 'tools': [{'name': TOOL}]}
    result = middleware['llm_request'](request, api_mode='chat_completions', **IDS)
    assert set(result) == {'request'}
    rewritten = result['request']
    assert rewritten['messages'][-1] == {'role': 'system', 'content': 'admitted facts'}
    assert rpc_calls == [('model', {**IDS, 'api_mode': 'chat_completions', 'tools': request['tools']})]

    steer = {'action': 'steer', 'subagent_id': 'worker-a', 'message': '补充 amendment_id:fixture-42'}
    assert hooks['pre_tool_call']('delegate_task', steer, **IDS) is None
    operation, evidence = rpc_calls[-1]
    assert operation == 'decide' and evidence['tool_name'] == 'delegate_task' and evidence['args'] == steer
    assert all(evidence[key] == value for key, value in IDS.items())

    args = {'target': 'child'}
    assert middleware['tool_request'](args, **IDS) == {'args': args}
    seen = []
    value = object()
    assert middleware['tool_execution'](args, lambda current: seen.append(current) or value, **IDS) is value
    assert seen == [args]


@pytest.mark.parametrize('result', [
    {'_multimodal': True, 'content': [{'type': 'text', 'text': SERIALIZED},
        {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,Zml4dHVyZQ=='}}], 'text_summary': 'receipt'},
    SERIALIZED,
    {'content': [{'type': 'image', 'mimeType': 'image/png', 'data': 'AAAA'}]},
])
def test_admitted_package_result_passes_unchanged(result, monkeypatch):
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    before = copy.deepcopy(result)
    calls = []
    def rpc(operation, body=None):
        calls.append(operation)
        return {'tools': [TOOL]} if operation == 'catalog' else {'model_view': None}
    monkeypatch.setattr(gateway, 'rpc', rpc)
    assert gateway.transform(TOOL, {}, result=result, **IDS) is None
    assert result == before
    assert calls == ['catalog', 'receipt']


def test_catalog_tool_gets_the_admitted_model_view(monkeypatch):
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None:
        {'tools': [TOOL]} if operation == 'catalog' else {'model_view': 'admitted result'})
    assert gateway.transform(TOOL, {}, result='legacy result', **IDS) == 'admitted result'


def test_service_loss_blocks_execution_and_returns_unknown_for_legacy_text(monkeypatch):
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    monkeypatch.setattr(gateway, 'rpc', lambda *args: (_ for _ in ()).throw(TimeoutError()))
    assert gateway.pre(TOOL, {}, **IDS)['action'] == 'block'
    assert gateway.transform(TOOL, {}, result='legacy', **IDS) == '执行结果暂时无法确认。'
    complete = {'structuredContent': RECEIPT, 'content': [{'type': 'image', 'mimeType': 'image/png', 'data': 'AAAA'}]}
    assert gateway.transform(
        'mcp__yimi_shared__dynamic__capture', {}, result=complete, **IDS) == '执行结果暂时无法确认。'


def test_unreceipted_nontext_is_replaced_by_unknown_without_mutating_it(monkeypatch):
    gateway = plugin.Gateway({'capability_tools': [TOOL]})
    raw = {'content': [{'type': 'image', 'data': 'fixture', 'mimeType': 'image/png'}]}
    before = copy.deepcopy(raw)
    monkeypatch.setattr(gateway, 'rpc', lambda *args: (_ for _ in ()).throw(TimeoutError()))
    assert gateway.transform(TOOL, {}, result=raw, **IDS) == '执行结果暂时无法确认。'
    assert raw == before
