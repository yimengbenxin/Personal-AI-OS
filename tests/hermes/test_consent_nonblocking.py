"""Real native hook/middleware/approval queues, with an isolated tool sink."""
import json
from io import BytesIO
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from queue import Queue
from threading import Event
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest

from test_provider_context import schemas, native_runtime


@pytest.fixture
def consent(monkeypatch, tmp_path, request, schemas, native_runtime):
    import model_tools
    from gateway import session_context
    from hermes_cli import lifecycle, plugins
    from agent.tool_executor import _ConcurrentBatch, _ToolCallRef, _WorkerStartOnce
    from agent.agent_runtime_helpers import invoke_tool
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools import approval, approval_context
    from plugins.memory import _load_provider_from_dir

    memory_first = getattr(request, 'param', 'general-first') == 'memory-first'
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/__init__.py'
    token = set_hermes_home_override(tmp_path)
    key_file = tmp_path / 'internal.key'
    key_file.write_text('synthetic-consent-internal-key')
    (tmp_path / 'config.yaml').write_text(json.dumps({
        'plugins': {'allow_deprecated_imports': True, 'entries': {
            'personal_aios': {'allow_tool_override': True}}},
        'security': {'tirith_enabled': False},
        'personal_aios': {'internal_base_url': 'http://127.0.0.1:9',
                          'internal_key_file': str(key_file)}}))
    def contracts(request, **kwargs):
        assert request.full_url == 'http://127.0.0.1:9/internal/hermes/tool-contracts'
        assert request.data is None
        return BytesIO(json.dumps(schemas).encode())
    monkeypatch.setattr('urllib.request.urlopen', contracts)
    manager = plugins.PluginManager()
    monkeypatch.setattr(plugins, '_delivery_manager', lambda: manager)
    monkeypatch.setattr(plugins, 'get_plugin_manager', lambda: manager)
    context = plugins.PluginContext(plugins.PluginManifest(name='call-fixture', source='bundled'), manager)
    context.register_middleware('tool_request', native_runtime.gateway.request)
    context.register_middleware('tool_execution', native_runtime.gateway.execution)
    cards, records, executions, posts, checks, public_calls, observations = Queue(), {}, [], [], [], [], []
    def gateway_rpc(operation, body=None):
        if operation == 'catalog':
            return {'tools': ['terminal']}
        if operation == 'receipt':
            return {'model_view': body['result']}
        assert operation == 'observe'
        observations.append(body)
    monkeypatch.setattr(native_runtime.gateway, 'rpc', gateway_rpc)
    context.register_hook('post_tool_call', native_runtime.gateway.post)

    def request(path, body=None, **kwargs):
        if path.endswith('/tool-contracts'):
            return schemas
        if path.endswith('/tool-context'):
            assert all(body.get(key) for key in ('session_id', 'task_id', 'turn_id', 'tool_call_id', 'api_request_id'))
            return {'context': {'run_id': 'run-' + body['task_id'],
                'session_id': body['session_id'], 'tool_call_id': body['tool_call_id']}}
        if path.endswith('/effect-consent'):
            checks.append(json.loads(json.dumps(body)))
            if body.get('action') != 'revoke':
                raise HTTPError('http://fixture/effect-consent', 400, 'action', {},
                                BytesIO(b'{"error_code":"EFFECT_ACTION_INVALID"}'))
            if set(body['effect']) - {'kind', 'recipient', 'task_type', 'requested', 'summary'}:
                raise HTTPError('http://fixture/effect-consent', 400, 'classification', {},
                                BytesIO(b'{"error_code":"EFFECT_CLASSIFICATION_REQUIRED"}'))
            return {'status': 'revoked', 'recipient': body['effect']['recipient'], 'task_type': body['effect']['task_type']}
        assert path.endswith('/phone-task-context') or path.endswith('/schedule-context')
        return {'principal_id': 'owner', 'job_id': 'job-fixture', 'origin_processed_event_id': 'origin-fixture'}

    provider = SimpleNamespace(_request=request)
    def load_memory():
        loaded = _load_provider_from_dir(source.parent / 'memory')
        assert loaded is not None
        monkeypatch.setattr(type(loaded), '_request', lambda self, path, body=None, **kwargs: provider._request(path, body, **kwargs))
    if memory_first:
        load_memory()
    manager._load_plugin(plugins.PluginManifest(name='personal_aios', key='personal_aios', source='user', path=str(source.parent)))
    assert manager._plugins['personal_aios'].enabled, manager._plugins['personal_aios'].error
    module = manager._plugins['personal_aios'].module
    monkeypatch.setattr(module.PersonalAIOSProvider, '_request', lambda self, path, body=None, **kwargs: provider._request(path, body, **kwargs))
    if not memory_first:
        load_memory()
    manager._hooks.setdefault('post_tool_call', []).append(lambda **event: posts.append(event))
    monkeypatch.setattr(plugins, '_resolve_hook_callback_timeout', lambda: 30.0)
    monkeypatch.setattr(lifecycle, 'invoke_hook', manager.invoke_hook)
    monkeypatch.setattr(lifecycle, 'has_hook', lambda name: bool(manager._hooks.get(name)))
    monkeypatch.setattr(approval_context, '_get_approval_timeout', lambda: 120)

    native_dispatch = model_tools.registry.dispatch
    def sink(name, args, **kwargs):
        from integrations.hermes.yimi_gateway import current_call
        public_calls.append((name, current_call()))
        executions.append((name, args))
        if name in {'execute_code', 'terminal', 'paios_effect_check'}:
            return native_dispatch(name, args, **kwargs)
        return json.dumps({'status': 'started' if name.endswith('phone_task') else 'ok'})
    monkeypatch.setattr(model_tools.registry, 'dispatch', sink)

    def call(name, args, session='owner-session', call_id='call-gated', begin=None):
        home_token = set_hermes_home_override(tmp_path)
        tokens = session_context.set_session_vars(platform='api_server', session_id=session, session_key=session)
        approval_token = approval_context.set_current_session_key(session)
        try:
            agent = SimpleNamespace(session_id=session, _current_turn_id='turn-' + call_id,
                _current_api_request_id='request-' + call_id, quiet_mode=True, tool_progress_callback=None, tool_start_callback=None,
                _checkpoint_mgr=SimpleNamespace(enabled=False), _touch_activity=lambda *a: None,
                _memory_manager=None, _context_engine_tool_names=set(), valid_tool_names={'execute_code', 'terminal'},
                _tool_guardrails=SimpleNamespace(before_call=lambda *a: SimpleNamespace(allows_execution=True)))
            agent._invoke_tool = lambda *a, **k: invoke_tool(agent, *a, **k)
            batch = _ConcurrentBatch(agent, [], session, [], None)
            outcome = batch._dispatch_worker(0, _ToolCallRef(name, args, session, call_id, []),
                None, begin or _WorkerStartOnce(batch.gate, 0, name))
            assert outcome is not None, 'the isolated batch was not abandoned'
            return json.loads(outcome.result)

        finally:
            approval_context.reset_current_session_key(approval_token)
            session_context.clear_session_vars(tokens)
            reset_hermes_home_override(home_token)

    approval.register_gateway_notify('owner-session', cards.put)
    def confirm(card):
        return approval.resolve_gateway_approval('owner-session', 'once', request_id=card['request_id'],
            confirmation={'confirmation_id': card['request_id'], 'confirmed_by': 'owner',
                          'surface': {'device_id': 'fixture-phone', 'device_type': 'phone'}})
    pool = ThreadPoolExecutor(max_workers=3)
    state = SimpleNamespace(call=call, pool=pool, cards=cards, records=records, executions=executions, checks=checks,module=module,
                            manager=manager, approval=approval, provider=provider, confirm=confirm, start_gates=[],
                            posts=posts, public_calls=public_calls, observations=observations)
    yield state
    approval.unregister_gateway_notify('owner-session')
    for start in state.start_gates:
        start.abandon()
    pool.shutdown(wait=True)
    manager.unload()
    reset_hermes_home_override(token)


def test_execute_code_terminal_returns_through_native_chain(consent, monkeypatch, tmp_path):
    from agent.tool_executor import _StartOrderGate, _WorkerStartOnce
    from tools import approval_gateway_wait, code_execution_tool, code_kernel
    monkeypatch.setenv('TERMINAL_ENV', 'local')
    monkeypatch.setenv('TERMINAL_CWD', str(tmp_path))
    monkeypatch.setattr(code_execution_tool, '_load_config', lambda: {'mode': 'strict', 'timeout': 8})
    start = _StartOrderGate(120)
    consent.start_gates.append(start)
    waiting = Event()
    poll = approval_gateway_wait._poll_event
    def observe_wait(event, *args, **kwargs):
        wait = event.wait
        def observed_event_wait(*wait_args, **wait_kwargs):
            waiting.set()
            return wait(*wait_args, **wait_kwargs)
        event.wait = observed_event_wait
        return poll(event, *args, **kwargs)
    monkeypatch.setattr(approval_gateway_wait, '_poll_event', observe_wait)
    try:
        future = consent.pool.submit(consent.call, 'execute_code', {
            'code': 'from hermes_tools import terminal\nprint(terminal(command="printf nested-returned")["output"])'},
            'owner-session', 'code-call', _WorkerStartOnce(start, 0, 'execute_code'))
        card = consent.cards.get(timeout=5)
        assert card['pattern_key'] == 'execute_code'
        assert waiting.wait(5) and not future.done()
        other = consent.pool.submit(consent.call, 'read_file', {'path': 'fixture'},
            'owner-session', 'read-while-waiting', _WorkerStartOnce(start, 1, 'read_file'))
        assert other.result(timeout=5) == {'status': 'ok'}
        assert not future.done()
        consent.approval.resolve_gateway_approval('owner-session', 'once', request_id=card['request_id'])
        result = future.result(timeout=12)
        assert result['status'] == 'success', result
        assert 'nested-returned' in result['output']
        assert [name for name, _ in consent.executions] == ['execute_code', 'read_file', 'terminal']
        nested = [event for event in consent.posts if event['tool_name'] == 'terminal']
        from uuid import UUID
        parent = next(call for name, call in consent.public_calls if name == 'execute_code')
        child = next(call for name, call in consent.public_calls if name == 'terminal')
        assert len(nested) == 1
        assert UUID(child['tool_call_id']).int != 0
        assert child['tool_call_id'] != parent['tool_call_id'] == 'code-call'
        assert {key: child[key] for key in child if key != 'tool_call_id'} == {
            key: parent[key] for key in parent if key != 'tool_call_id'}
        assert nested[0]['task_id'] == parent['task_id']
        observed = [event for event in consent.observations if event['tool_name'] == 'terminal']
        assert len(observed) == 1
        assert {key: observed[0][key] for key in child} == child
        assert consent.cards.empty() and consent.checks == []
    finally:
        consent.approval.resolve_gateway_approval('owner-session', 'deny', resolve_all=True)
        start.abandon()
        code_kernel.shutdown_all_kernels()


@pytest.mark.parametrize('consent', ['general-first', 'memory-first'], indirect=True)
def test_send_check_defers_to_the_capability_and_other_work_can_continue(consent):
    result = consent.call('paios_effect_check', {'recipient': 'email:fixture@example.com', 'task_type': 'message.file'})
    assert result == {'revoked': True, 'recipient': 'email:fixture@example.com', 'task_type': 'message.file'}
    assert consent.call('read_file', {'path': 'fixture'}, call_id='read-next') == {'status': 'ok'}
    assert consent.cards.empty() and not consent.records
    assert consent.checks[-1]['action'] == 'revoke'
    assert not any(body.get('approved') for body in consent.checks)


def test_retired_phone_gate_cannot_fail_open(consent, monkeypatch):
    def fail(*args):
        raise RuntimeError('synthetic')
    monkeypatch.setattr(consent.module.PersonalAIOSProvider, 'capability_enabled', fail)
    assert consent.call('phone_start', {}) == {'error': 'EFFECT_GATE_FAILED: RuntimeError'}
    assert consent.executions == []
