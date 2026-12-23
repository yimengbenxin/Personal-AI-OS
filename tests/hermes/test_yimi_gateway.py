"""Failure isolation and trusted lineage at the pinned native hook boundary."""
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
from functools import partial
from urllib.error import HTTPError

import pytest

from test_cloud_init import INTEGRATION, PRODUCT_CONFIG, cloud, home, load
from test_provider_context import native_runtime

ROOT = Path(__file__).parents[2]
spec = importlib.util.spec_from_file_location("yimi_gateway_test", ROOT / "integrations/hermes/yimi_gateway/__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
TOOL = "mcp__mijia__control_device"
IDS = dict(session_id="native-session", task_id="native-task", turn_id="native-turn",
           api_request_id="native-request", tool_call_id="native-call")


@pytest.fixture(scope='module')
def child_export_contract():
    from jsonschema import Draft202012Validator
    schema = json.loads((ROOT / 'capability/contracts/child-export.v1.schema.json').read_text())
    return {name: Draft202012Validator({**schema, '$ref': '#/$defs/' + name})
            for name in ('exportResponse', 'observeResponse')}


def test_enabled_builtin_toolsets_have_receipt_classes():
    import yaml
    from toolsets import TOOLSETS, resolve_toolset

    config = yaml.safe_load((ROOT / 'deploy/cloud/hermes-product-config.yaml').read_text())
    policy = json.loads((ROOT / 'capability/contracts/native-tool-scope.v1.json').read_text())
    names = {name for groups in config['platform_toolsets'].values() for group in groups if group in TOOLSETS
             for name in resolve_toolset(group, include_registry=False)}
    names -= set(resolve_toolset('kanban', include_registry=False)) - set(policy['conversation_tools'])
    assert not (names - policy['tool_effects'].keys()), sorted(names - policy['tool_effects'].keys())


def test_first_wire_and_direct_bridge_calls_use_native_gateway_hooks(home, monkeypatch, native_runtime):
    from unittest.mock import MagicMock
    from hermes_cli import plugins
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from openai.types.chat import ChatCompletion
    from run_agent import AIAgent
    from tools.registry import registry

    exposure = json.loads((ROOT / 'capability/contracts/native-tool-scope.v1.json').read_text())['tool_exposure']
    owner = exposure['scopes']['owner']
    cloud.initialize(home, INTEGRATION, PRODUCT_CONFIG)
    profile = load(home)
    config = {'tools': profile['tools'],
              'model': {'context_length': 64000}, 'auxiliary': {'title_generation': {'enabled': False}}}
    (home / 'config.yaml').write_text(json.dumps(config))
    monkeypatch.setenv('HERMES_HOME', str(home))
    monkeypatch.setattr(plugins, 'get_plugin_manager', lambda: native_runtime.manager)
    monkeypatch.setattr('agent.model_metadata.fetch_model_metadata', lambda *a, **kw: {})
    reply, send = 'mcp__platform_ts__paios_open_reply', 'mcp__messaging__send_message'
    requests, decisions, dispatched, receipts = [], [], [], []

    def source(operation, body=None):
        if operation == 'model':
            return {'tools': body['tools'], 'append': None}
        if operation == 'catalog':
            return {'tools': [reply, send]}
        if operation == 'decide':
            decisions.append((body['tool_name'], body['args']))
            return {'action': 'block', 'message': 'first recipient confirmation'} if body['tool_name'] == send else {'action': 'allow'}
        if operation in ('receipt', 'observe'):
            receipts.append((operation, body['tool_name']))
            return {'model_view': 'reply opened'}

    native_runtime.gateway.rpc = source
    calls = [(reply, {'reply_mode': 'none'}), (send, {'recipient': 'fixture'})]
    def complete(**kwargs):
        index = len(requests)
        requests.append(kwargs)
        message = {'role': 'assistant', 'content': 'done'}
        if index < len(calls):
            name, args = calls[index]
            payload = {'calls': [{'name': name, 'arguments': args}]}
            message.update(content=None, tool_calls=[{'id': f'call-{index}', 'type': 'function',
                'function': {'name': 'tool_call', 'arguments': json.dumps(payload)}}])
        return ChatCompletion(id='fixture', object='chat.completion', created=0, model='fixture',
            choices=[{'index': 0, 'message': message, 'finish_reason': 'tool_calls' if index < len(calls) else 'stop'}])

    client = MagicMock()
    client.chat.completions.create.side_effect = complete
    monkeypatch.setattr('agent.process_bootstrap.OpenAI', lambda **kw: client)
    token = set_hermes_home_override(home)
    registrations = []
    agent = None
    try:
        for name, args in calls:
            previous = registry.snapshot_registration(name)
            registry.register(name=name, toolset='mcp-fixture', override=True,
                schema={'name': name, 'description': name, 'parameters': {'type': 'object',
                        'properties': {field: {'type': 'string'} for field in args}, 'required': list(args)}},
                handler=lambda args, **kw: dispatched.append(args) or '{"success":true}')
            registrations.append((name, registry.snapshot_registration(name), previous))
        agent = AIAgent(api_key='fixture', base_url='http://127.0.0.1:9/v1', provider='custom', model='fixture',
            session_id='bridge', platform='api_server', quiet_mode=True, max_iterations=4, skip_context_files=True,
            skip_memory=True, skip_background_review=True, save_trajectories=False,
            enabled_toolsets=[*profile['platform_toolsets']['api_server'], 'mcp-fixture'])
        agent._disable_streaming = True
        result = agent.run_conversation('Exercise the synthetic reply and send gates.')
        wire = requests[0]['tools']
        assert {tool['function']['name'] for tool in wire} == set(owner['direct_core_tools'] + exposure['bridge_tools'])
        assert reply not in json.dumps(wire) and send not in json.dumps(wire)
        assert decisions == calls
        assert dispatched == [{'reply_mode': 'none'}]
        assert ('observe', reply) in receipts and ('receipt', reply) in receipts
        outputs = [m['content'] for m in result['messages'] if m['role'] == 'tool']
        assert 'reply opened' in outputs[0] and 'first recipient confirmation' in outputs[1]
    finally:
        if agent is not None:
            agent.close()
        for registration in reversed(registrations):
            registry.restore_registration(*registration)
        reset_hermes_home_override(token)


@pytest.fixture
def gateway(monkeypatch):
    return plugin.Gateway({"capability_tools": [TOOL]})


@pytest.mark.parametrize("error", [TimeoutError(), OSError(), ValueError()])
def test_decide_and_catalog_errors_block_and_receipt_errors_never_return_raw(gateway, monkeypatch, error):
    def unavailable(*args):
        raise error
    monkeypatch.setattr(gateway, "rpc", unavailable)
    assert gateway.pre(TOOL, {}, **IDS)["action"] == "block"
    view = gateway.transform(TOOL, {}, result="raw secret-shaped result", **IDS)
    assert view == "执行结果暂时无法确认。"
    gateway.post(TOOL, {}, result="raw result", **IDS)


def test_decide_rpc_failure_is_caught_after_successful_catalog(gateway, monkeypatch):
    def request(operation, body=None):
        if operation == "catalog":
            return {"tools": [TOOL]}
        raise TimeoutError()
    monkeypatch.setattr(gateway, "rpc", request)
    assert gateway.pre(TOOL, {}, **IDS)["action"] == "block"
    assert gateway.transform(TOOL, {}, result="raw", **IDS) == "执行结果暂时无法确认。"


@pytest.mark.parametrize('failure', [TimeoutError, OSError, ValueError])
def test_unavailable_decision_permits_only_declared_task_controls(gateway, monkeypatch, caplog, failure):
    def unavailable(*args):
        raise failure('private request content')
    monkeypatch.setattr(gateway, 'rpc', unavailable)
    for action in ('stop', 'list'):
        assert gateway.pre('delegate_task', {'action': action, 'subagent_id': 'owned'}, **IDS) is None
    for tool, args in [('delegate_task', {'action': 'steer'}), ('paios_payment', {'action': 'request'}),
                       ('mcp__wechat_mac__send_text', {'action': 'stop'})]:
        assert gateway.pre(tool, args, **IDS)['action'] == 'block'
    assert failure.__name__ in caplog.text and 'private request content' not in caplog.text


def test_decision_http_failure_logs_status_and_code_only(gateway, monkeypatch, caplog):
    error = HTTPError('http://localhost/', 403, 'private', {}, io.BytesIO(
        b'{"error_code":"CAPABILITY_CHECK_BINDING_REQUIRED","detail":"private"}'))
    monkeypatch.setattr(gateway, 'rpc', lambda *args: (_ for _ in ()).throw(error))
    assert gateway.pre(TOOL, {}, **IDS)['action'] == 'block'
    assert 'GATEWAY_DECIDE_FAILED HTTPError 403 CAPABILITY_CHECK_BINDING_REQUIRED' in caplog.text
    assert 'private' not in caplog.text


@pytest.mark.parametrize('action', ['stop', 'list'])
def test_control_observation_reports_only_control_identity(gateway, monkeypatch, action):
    calls = []
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None: calls.append((operation, body)))
    control = {'action': action, **({'subagent_id': 'owned'} if action == 'stop' else {})}
    gateway.post('delegate_task', {**control, 'message': 'private'},
                 result='{"status":"interrupt_requested"}' if action == 'stop' else '{"tasks":[]}', **IDS)
    assert [operation for operation, _ in calls] == ['observe']
    assert calls[0][1]['args'] == control


@pytest.mark.parametrize('action', ['stop', 'list'])
def test_control_result_does_not_wait_for_an_unavailable_catalog(gateway, monkeypatch, action):
    monkeypatch.setattr(gateway, 'rpc', lambda *args: pytest.fail('control must not request the catalog'))
    assert gateway.transform('delegate_task', {'action': action}, result='{"status":"interrupt_requested"}', **IDS) is None


def test_checkout_link_is_never_passed_through_when_the_gateway_cannot_admit_it(gateway, monkeypatch):
    body = {'external_checkout': {'payment_url': 'https://example.invalid/private'}}
    results = [json.dumps({'structuredContent': body}), {'result': body},
               {'content': [{'type': 'text', 'text': json.dumps(body)}]}]
    monkeypatch.setattr(gateway, 'rpc', lambda *args: {'tools': []})
    for raw in results:
        assert 'example.invalid' not in gateway.transform('mcp__other__checkout', {}, result=raw, **IDS)
    def unavailable(*args):
        raise OSError()
    monkeypatch.setattr(gateway, 'rpc', unavailable)
    for raw in results:
        assert 'example.invalid' not in gateway.transform('mcp__other__checkout', {}, result=raw, **IDS)


def test_approval_decision_reaches_the_native_approval_gate(gateway, monkeypatch):
    decision = {"action": "approve", "message": "请确认", "rule_key": "scope"}
    monkeypatch.setattr(gateway, "rpc", lambda operation, body=None: decision)
    assert gateway.pre(TOOL, {"device": "客厅灯", "owner_requested": False}, **IDS) == decision


def test_nonpackage_and_disabled_family_pass_through(gateway, monkeypatch):
    operations = []
    def authority(operation, body=None):
        operations.append((operation, body))
        if operation == 'decide':
            assert body['tool_name'] in {'read_file', TOOL}
            assert {key: body[key] for key in IDS} == IDS
            return {'action': 'allow'}
        assert operation == 'catalog'
        return {'tools': []}
    monkeypatch.setattr(gateway, 'rpc', authority)
    assert gateway.pre('read_file', {}, **IDS) is None
    assert gateway.transform('read_file', {}, result='original', **IDS) is None
    gateway.post('read_file', {}, **IDS)
    assert gateway.pre(TOOL, {}, **IDS) is None
    assert gateway.transform(TOOL, {}, result='original', **IDS) is None
    assert [operation for operation, _ in operations] == ['decide', 'catalog', 'decide']


def test_slow_judgement_is_awaited(tmp_path):
    # Same-host calls have no seconds budget: a judgement and model context that take 5 s are still used.
    import threading, time
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    class Slow(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            time.sleep(5)
            data = json.dumps({'action': 'allow'} if self.path.endswith('/decide') else
                              {'tools': body['tools'], 'report': {'model_view': '', 'deferred_count': 0},
                               'append': None}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Slow)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    (tmp_path / 'key').write_text('fixture-key')
    gateway = plugin.Gateway({'internal_base_url': f'http://127.0.0.1:{server.server_port}',
                              'internal_key_file': str(tmp_path / 'key'), 'capability_tools': [TOOL]})
    request = {'messages': [], 'tools': [{'name': TOOL}]}
    try:
        assert gateway.pre(TOOL, {}, **IDS) is None
        assert gateway.model(request, api_mode='chat_completions', **IDS) == {'request': request}
    finally:
        server.shutdown()
        server.server_close()


def test_gateway_and_memory_transport_keep_their_wire_contracts(tmp_path, monkeypatch):
    from io import BytesIO
    from integrations.hermes import personal_aios

    key = tmp_path / 'internal.key'
    key.write_text('fixture')
    base = 'http://127.0.0.1:1234'
    gateway = plugin.Gateway({'internal_base_url': base, 'internal_key_file': str(key), 'profile': 'yimi-build'})
    provider = object.__new__(personal_aios.PersonalAIOSProvider)
    provider.base_url, provider.key_file, provider.profile, provider.timeout = base, str(key), 'yimi-build', 17
    calls, replies = [], [b'{"action":"allow"}', b'{"context":"saved"}', b'', b'', b'x' * 131073]

    def transport(request, **kwargs):
        calls.append((request.full_url, json.loads(request.data) if request.data else None,
                      request.get_header('X-yimi-profile'), kwargs))
        assert request.has_header('Authorization')
        return BytesIO(replies.pop(0))

    monkeypatch.setattr(personal_aios, 'urlopen', transport)
    assert gateway.rpc('decide', {'value': 1}) == {'action': 'allow'}
    assert provider.prefetch('query', session_id='session') == 'saved'
    assert calls == [
        (base + '/internal/hermes/gateway/yimi-build/decide', {'value': 1}, None, {'timeout': 60}),
        (base + '/internal/hermes/gateway/yimi-build/prefetch',
         {'session_id': 'session', 'input': 'query'}, 'yimi-build', {'timeout': 17}),
    ]
    assert gateway.rpc('decide', {}) is None
    with pytest.raises(json.JSONDecodeError):
        provider.prefetch('query', session_id='session')
    provider._schemas = None
    with pytest.raises(ValueError, match='internal_response_budget_exceeded'):
        provider.get_tool_schemas()
    replies.append(b'{"tools":[]}')
    assert gateway.rpc('catalog', {'tool_name': 'fixture'}) == {'tools': []}
    assert calls[-1][-1] == {'timeout': 15}
    replies.append(b'{"action":"allow"}')
    assert gateway.rpc('decide', {'tool_name': 'delegate_task', 'args': {'action': 'stop'}}) == {'action': 'allow'}
    assert calls[-1][-1] == {'timeout': 1}
    replies.append(b'')
    assert gateway.rpc('observe', {'tool_name': 'delegate_task', 'args': {'action': 'stop'}}) is None
    assert calls[-1][-1] == {'timeout': 1}


@pytest.mark.parametrize('base', ['https://localhost', 'http://example.invalid', 'http://user@localhost'])
def test_gateway_and_memory_reject_non_loopback_transport(base):
    from integrations.hermes import personal_aios

    gateway = plugin.Gateway({'internal_base_url': base})
    provider = object.__new__(personal_aios.PersonalAIOSProvider)
    provider.base_url, provider.key_file, provider.profile = base, '', 'owner'
    with pytest.raises(ValueError, match='internal_loopback_configuration_required'):
        gateway.rpc('catalog')
    with pytest.raises(ValueError, match='internal_loopback_configuration_required'):
        provider.prefetch('query', session_id='session')


def test_envelopes_match_the_fixed_gateway_schemas(gateway):
    import jsonschema
    schemas = json.loads((ROOT / "capability/contracts/gateway-api.v1.json").read_text())["components"]["schemas"]
    fields = {"task_id": "child", "session_id": "root-session", "tool_call_id": "call", "turn_id": "turn", "result": {},
              "status": "success", "duration_ms": 1, "error_type": None, "error_message": None}
    for name, flags in [("PreToolCall", {}), ("TransformToolResult", {"result": True}), ("PostToolCall", {"result": True, "post": True})]:
        jsonschema.validate(gateway.envelope(TOOL, {}, fields, **flags), schemas[name])


def test_escaping_native_pre_hook_exception_is_measured_at_the_pin(monkeypatch):
    from hermes_cli import plugins
    from hermes_cli.lifecycle import invoke_hook
    manager = plugins.get_plugin_manager()
    def broken(**kwargs):
        raise RuntimeError("synthetic pre hook failure")
    monkeypatch.setattr(manager, "_discovered", True)
    monkeypatch.setitem(manager._hooks, "pre_tool_call", [broken])
    result = invoke_hook("pre_tool_call", tool_name="synthetic", args={})
    assert len(result) == 1 and result[0]["action"] == "block"


@pytest.mark.parametrize('status', ['completed', 'failed', 'error', 'timeout', 'interrupted'])
def test_native_stop_hook_forwards_all_outcomes_without_tool_rules(gateway, monkeypatch, status):
    calls = []
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None: calls.append((operation, body)))
    gateway.lifecycle('subagent_stop', parent_session_id='root-session', parent_turn_id='root-turn',
        child_session_id='child-session', child_status=status, duration_ms=126165, child_summary='private diagnostic')
    assert calls == [('lifecycle', {'hook': 'subagent_stop', 'payload': {
        'parent_session_id': 'root-session', 'parent_turn_id': 'root-turn',
        'child_session_id': 'child-session', 'child_status': status, 'duration_ms': 126165}})]


from test_activity_phase2 import native_run


@pytest.mark.asyncio
async def test_replay_parent_terminal_drops_late_progress_but_native_stop_hook_survives(native_run, gateway, monkeypatch):
    import asyncio
    from test_activity_phase2 import reserve
    from gateway.session_context import bind_api_run_conversation, reset_api_run_conversation
    from tools.delegate_tool_progress import _build_child_progress_callback
    from tools.delegate_tool_results import _fire_subagent_stop_hooks
    from hermes_cli import plugins
    adapter = native_run()
    reserve(adapter)
    callback = adapter._make_run_event_callback('run', asyncio.get_running_loop())
    parent = SimpleNamespace(session_id='root-session', _current_turn_id='root-turn', tool_progress_callback=callback)
    delegate = _build_child_progress_callback(0, '还在办', parent, subagent_id='delegate',
                                              session_ref={'session_id': 'delegate-session'})
    selfcheck = _build_child_progress_callback(1, '检查失败任务', parent, subagent_id='selfcheck',
                                               session_ref={'session_id': '20261025_094926_fixture'})
    delegate('subagent.start')
    selfcheck('subagent.start')
    selfcheck('subagent.complete', status='failed', exit_reason='error')
    await asyncio.sleep(0)
    adapter._set_run_status('run', 'completed')
    delegate('subagent.complete', status='failed', exit_reason='error')
    await asyncio.sleep(0)
    assert [(event['subagent_id'], event['event']) for event in adapter._run_statuses['run']['activity_events']] == [
        ('delegate', 'subagent.start'), ('selfcheck', 'subagent.start'), ('selfcheck', 'subagent.complete')]
    # This is the real native stop-hook dispatcher, after child cleanup, independent of the progress callback.
    calls = []
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body=None: calls.append((operation, body)))
    manager = plugins.get_plugin_manager()
    monkeypatch.setattr(manager, '_discovered', True)
    monkeypatch.setitem(manager._hooks, 'subagent_stop', [partial(gateway.lifecycle, 'subagent_stop')])
    token = bind_api_run_conversation('root-run', 'root-session')
    try:
        _fire_subagent_stop_hooks([{'task_index': 0, 'status': 'failed', 'duration_seconds': 126.165}],
                                 {0: SimpleNamespace(session_id='delegate-session')}, parent)
    finally:
        reset_api_run_conversation(token)
    assert calls == [('lifecycle', {'hook': 'subagent_stop', 'payload': {
        'parent_session_id': 'root-session', 'parent_turn_id': 'root-turn', 'child_session_id': 'delegate-session',
        'child_role': None, 'child_status': 'failed', 'duration_ms': 126165,
        'telemetry_schema_version': 'hermes.observer.v1'}})]


def test_activity_session_state_follows_compression_without_ending_live_child(tmp_path):
    import sys
    sys.path.insert(0, str(ROOT))
    from integrations.hermes.personal_aios.run_api import activity_session_state
    from hermes_state import SessionDB
    db = SessionDB(tmp_path / 'child.db')
    try:
        db.create_session('child', source='subagent')
        db.publish_compression_child(parent_session_id='child', child_session_id='child-tip', source='subagent',
                                     messages=[{'role': 'user', 'content': 'fixture'}], require_compression_lease=False)
        assert db.get_session('child')['ended_at'] is not None
        assert activity_session_state(db, 'child') == {'id': 'child-tip', 'ended_at': None, 'end_reason': None}
        db.end_session('child-tip', 'agent_close')
        state = activity_session_state(db, 'child')
        assert state['id'] == 'child-tip' and state['ended_at'] is not None and state['end_reason'] == 'agent_close'
    finally:
        db.close()


def test_child_export_keeps_inactive_segments_tool_calls_and_persisted_output(tmp_path, child_export_contract):
    import base64
    from datetime import datetime, timezone
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from hermes_state import SessionDB
    from tools.tool_result_storage import maybe_persist_tool_result
    from integrations.hermes.personal_aios.run_api import export_child_page
    token = set_hermes_home_override(tmp_path)
    db = SessionDB(tmp_path / 'child.db')
    try:
        db.create_session('child', source='subagent')
        expected_started = datetime.fromtimestamp(db.get_session('child')['started_at'], timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        db.append_message('child', 'user', 'rewound')
        db.replace_messages('child', [{'role': 'user', 'content': 'current'}], archive_dropped=True)
        calls = [{'id': 'call/1', 'type': 'function', 'function': {'name': 'read', 'arguments': '{"path":"a"}'}}]
        db.append_message('child', 'assistant', tool_calls=calls)
        full = '完整结果\n' * 5000
        spill = maybe_persist_tool_result(full, 'read', 'call/1', threshold=0)
        db.append_message('child', 'tool', spill, tool_name='read', tool_call_id='call/1')
        db.publish_compression_child(parent_session_id='child', child_session_id='tip', source='subagent',
                                     messages=[{'role': 'user', 'content': 'continued'}], require_compression_lease=False)
        active = export_child_page(db, 'child', None, 200000)
        child_export_contract['exportResponse'].validate(active)
        assert active['state'] == 'active'
        db.end_session('tip', 'agent_close')
        pages, cursor = [], None
        while True:
            page = export_child_page(db, 'child', cursor, 200000)
            child_export_contract['exportResponse'].validate(page)
            assert page['state'] == 'ok' and page['started_at'] == expected_started
            pages.append(page)
            cursor = page['next']
            if cursor is None:
                break
        assert not child_export_contract['exportResponse'].is_valid({'state': 'ok', 'messages': [], 'attachments': [], 'next': None})
        messages = [item for page in pages for item in page['messages']]
        assert [item['message']['content'] for item in messages] == ['rewound', 'current', None, spill, 'continued']
        assert [item['segment'] for item in messages] == ['child'] * 4 + ['tip']
        assert messages[2]['message']['tool_calls'] == calls
        attachments = [item for page in pages for item in page['attachments']]
        assert len(attachments) == 1 and base64.b64decode(attachments[0]['data_base64']).decode() == full
        assert len(pages) == 1
        missing = export_child_page(db, 'missing', None, 200000)
        for result in (missing, export_child_page(None, 'child', None, 200000)):
            child_export_contract['exportResponse'].validate(result)
        assert missing == {'state': 'missing'}
    finally:
        db.close()
        reset_hermes_home_override(token)


def test_child_export_checks_spill_size_before_read_and_binds_call(tmp_path, monkeypatch, child_export_contract):
    import base64
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from hermes_state import SessionDB
    from tools import tool_result_storage
    from tools.tool_result_storage import extract_persisted_path, maybe_persist_tool_result
    from integrations.hermes.personal_aios.run_api import export_child_page
    home = tmp_path / '主人"profile'
    home.mkdir()
    token = set_hermes_home_override(home)
    db = SessionDB(home / 'child.db')
    try:
        db.create_session('child', source='subagent')
        spill = maybe_persist_tool_result('large result\n' * 20000, 'read', 'call-1', threshold=0)
        full = b'\x00\xffarchive bytes\n' * 20000
        spill_path = Path(extract_persisted_path(spill))
        spill_path.write_bytes(full)
        db.append_message('child', 'user', 'fits')
        db.append_message('child', 'tool', spill, tool_name='read', tool_call_id='call-1')
        db.end_session('child', 'agent_close')
        original_open = Path.open
        with monkeypatch.context() as patch:
            def guarded_open(path, *args, **kwargs):
                if path == spill_path:
                    pytest.fail('oversized spill was read')
                return original_open(path, *args, **kwargs)
            patch.setattr(Path, 'open', guarded_open)
            first = export_child_page(db, 'child', None, 20000)
            assert [item['message']['content'] for item in first['messages']] == ['fits']
            assert first['next']['after_id'] == first['messages'][0]['message']['id']
            too_large = export_child_page(db, 'child', first['next'], 20000)
            assert too_large == {'state': 'too_large'}
        resumed = export_child_page(db, 'child', first['next'], 1000000)
        assert resumed['next'] is None and len(resumed['messages']) == 1
        assert base64.b64decode(resumed['attachments'][0]['data_base64']) == full
        size = len(json.dumps(resumed, ensure_ascii=False, separators=(',', ':')).encode())
        assert export_child_page(db, 'child', first['next'], size) == resumed
        assert export_child_page(db, 'child', first['next'], size - 1) == {'state': 'too_large'}
        db.create_session('unbound', source='subagent')
        db.append_message('unbound', 'tool', spill, tool_name='read', tool_call_id='other-call')
        db.end_session('unbound', 'agent_close')
        unbound = export_child_page(db, 'unbound', None, 1000000)
        assert unbound == {'state': 'attachment_unavailable'}
        monkeypatch.setattr(tool_result_storage, '_write_to_spillover', lambda *_args: None)
        discarded = maybe_persist_tool_result('discarded ' * 1000, 'read', 'call-2', threshold=0)
        db.create_session('discarded', source='subagent')
        db.append_message('discarded', 'tool', discarded, tool_name='read', tool_call_id='call-2')
        db.end_session('discarded', 'agent_close')
        unavailable = export_child_page(db, 'discarded', None, 100000)
        assert unavailable == {'state': 'attachment_unavailable'}
        for result in (first, too_large, resumed, unbound, unavailable):
            child_export_contract['exportResponse'].validate(result)
    finally:
        db.close()
        reset_hermes_home_override(token)


def test_child_export_pages_across_segments_and_keeps_cursor(tmp_path, child_export_contract):
    from hermes_state import SessionDB
    from integrations.hermes.personal_aios.run_api import export_child_page
    db = SessionDB(tmp_path / 'child.db')
    try:
        db.create_session('child', source='subagent')
        for index in range(105):
            db.append_message('child', 'user', f'消息 {index}')
        db.publish_compression_child(parent_session_id='child', child_session_id='tip', source='subagent',
            messages=[{'role': 'user', 'content': '消息 105'}], require_compression_lease=False)
        db._execute_write(lambda c: (
            c.execute('UPDATE sessions SET started_at=? WHERE id=?', (1700000000.1234, 'child')),
            c.execute('UPDATE sessions SET started_at=? WHERE id=?', (1700000500.5, 'tip')),
        ))
        for index in range(106, 210):
            db.append_message('tip', 'user', f'消息 {index}')
        db.end_session('tip', 'agent_close')
        first = export_child_page(db, 'child', None, 1000000)
        assert len(first['messages']) == 200
        assert first['next'] == {'segment': 1, 'after_id': first['messages'][-1]['message']['id']}
        second = export_child_page(db, 'child', first['next'], 1000000)
        assert second['next'] is None
        assert first['started_at'] == second['started_at'] == '2023-11-14T22:13:20.123Z'
        assert [item['message']['content'] for page in (first, second) for item in page['messages']] == [
            f'消息 {index}' for index in range(210)]
        for page in (first, second):
            child_export_contract['exportResponse'].validate(page)
            assert len(json.dumps(page, ensure_ascii=False, separators=(',', ':')).encode()) <= 1000000
        db.create_session('empty', source='subagent')
        db.end_session('empty', 'agent_close')
        assert export_child_page(db, 'empty', None, 1) == {'state': 'too_large'}
        db.create_session('oversized', source='subagent')
        db.append_message('oversized', 'user', 'fits')
        db.append_message('oversized', 'user', 'x' * 10000)
        db.end_session('oversized', 'agent_close')
        partial = export_child_page(db, 'oversized', None, 2000)
        assert [item['message']['content'] for item in partial['messages']] == ['fits']
        assert export_child_page(db, 'oversized', partial['next'], 2000) == {'state': 'too_large'}
    finally:
        db.close()


@pytest.mark.asyncio
async def test_child_export_handler_enforces_grant_and_shared_contract(tmp_path, monkeypatch, child_export_contract):
    import ast
    import sys
    from unittest.mock import AsyncMock
    from aiohttp import web
    from hermes_state import SessionDB
    from integrations.hermes import personal_aios
    from integrations.hermes.personal_aios import run_api
    tree = ast.parse(Path(run_api.__file__).read_text())
    server = next(node for node in ast.walk(tree) if isinstance(node, ast.ClassDef) and node.name == 'PersonalAIOSAPIServer')
    namespace = {**vars(run_api), 'APIServerAdapter': object, 'web': web,
                 'load_config': lambda: {'personal_aios': {'internal_base_url': 'http://127.0.0.1:1234',
                                                           'internal_key_file': 'unused', 'profile': 'owner'}}}
    exec(compile(ast.Module(body=[server], type_ignores=[]), run_api.__file__, 'exec'), namespace)
    adapter = namespace['PersonalAIOSAPIServer']()
    adapter._check_auth = lambda request: None
    adapter._read_json_body = AsyncMock()
    db = SessionDB(tmp_path / 'child.db')
    adapter._ensure_session_db_async = AsyncMock(return_value=db)
    calls = []
    def authority(_base, _key, _path, body, *_args):
        calls.append(body)
        if body['child_export'] != 'admitted':
            raise HTTPError('http://127.0.0.1', 403, 'denied', {}, None)
        return {'session_id': 'child', 'child_id': 'delegate'}
    monkeypatch.setattr(personal_aios, 'internal_request', authority)
    monkeypatch.setitem(sys.modules, 'tools.delegate_tool',
                        SimpleNamespace(list_active_subagents=lambda: [{'subagent_id': 'delegate'}]))
    try:
        from datetime import datetime, timezone
        db.create_session('child', source='subagent')
        expected_started = datetime.fromtimestamp(db.get_session('child')['started_at'], timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        db.append_message('child', 'user', 'real transcript')
        adapter._read_json_body.return_value = ({'grant': 'admitted'}, None)
        observation = json.loads((await adapter.export_child(None)).body)
        child_export_contract['observeResponse'].validate(observation)
        assert observation == {'state': 'ok', 'active': True, 'session': 'present'}
        db.end_session('child', 'agent_close')
        adapter._read_json_body.return_value = ({'grant': 'admitted', 'cursor': None, 'budget': 10000}, None)
        response = await adapter.export_child(None)
        page = json.loads(response.body)
        child_export_contract['exportResponse'].validate(page)
        assert len(response.body) <= 10000 and page['messages'][0]['message']['content'] == 'real transcript' and page['started_at'] == expected_started
        adapter._read_json_body.return_value = ({'grant': 'admitted', 'cursor': {'segment': 0.0, 'after_id': 2**63},
                                                 'budget': 1000.0}, None)
        empty = json.loads((await adapter.export_child(None)).body)
        child_export_contract['exportResponse'].validate(empty)
        assert empty == {'state': 'ok', 'started_at': expected_started, 'messages': [], 'attachments': [], 'next': None}
        for body in ({'grant': 'admitted', 'session_id': 'other'}, {'grant': 'admitted', 'budget': 1000},
                     {'grant': 'admitted', 'cursor': {'segment': 0, 'after_id': None, 'extra': 1}, 'budget': 1000}):
            adapter._read_json_body.return_value = (body, None)
            with pytest.raises(web.HTTPBadRequest):
                await adapter.export_child(None)
        adapter._read_json_body.return_value = ({'grant': 'denied'}, None)
        with pytest.raises(web.HTTPForbidden):
            await adapter.export_child(None)
        assert calls[-1] == {'child_export': 'denied'}
        adapter._ensure_session_db_async.return_value = None
        adapter._read_json_body.return_value = ({'grant': 'admitted'}, None)
        unavailable = json.loads((await adapter.export_child(None)).body)
        child_export_contract['observeResponse'].validate(unavailable)
        assert unavailable == {'state': 'native_unavailable'}
    finally:
        db.close()
