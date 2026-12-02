"""Public request/execution middleware transports platform-owned policy and facts."""
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).parents[2]
spec = importlib.util.spec_from_file_location('model_gateway', ROOT / 'integrations/hermes/yimi_gateway/__init__.py')
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
IDS = dict(session_id='native-session', task_id='native-task', turn_id='native-turn',
           tool_call_id='native-call', api_request_id='native-attempt')


@pytest.mark.parametrize('bare_importable', [False, True])
def test_scoped_plugin_supplies_identity_to_provider_and_receipt(monkeypatch, bare_importable):
    # Production loads the gateway by a scoped plugin name; its directory is not on sys.path.
    monkeypatch.delitem(sys.modules, 'yimi_gateway', raising=False)
    monkeypatch.setattr(sys, 'path', [p for p in sys.path if Path(p).resolve() != ROOT / 'integrations/hermes'])
    if bare_importable:
        monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    def load(name):
        spec = importlib.util.spec_from_file_location(name, ROOT / 'integrations/hermes/personal_aios' / (name + '.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    calls = []
    provider = SimpleNamespace(_gateway_request=lambda operation, body: calls.append((operation, body)) or body)
    context, receipt = load('call_context'), load('receipt_source')
    gateway = plugin.Gateway({'capability_tools': []})
    gateway.execution({}, lambda _: (context.tool_context(provider),
        receipt.publish_receipt(provider, 'fixture', {'status': 'ok'})), **IDS)
    assert calls == [('tool-context', IDS),
                     ('source-receipt', {**IDS, 'source': 'fixture', 'receipt': {'status': 'ok'}})]


def test_nonpackage_builtin_dispatch_still_requires_platform_scope(monkeypatch):
    gateway = plugin.Gateway({'capability_tools': []})
    calls = []
    def rpc(operation, body=None):
        calls.append((operation, body))
        return {'tools': []} if operation == 'catalog' else {'action': 'block', 'message': 'guest_scope'}
    monkeypatch.setattr(gateway, 'rpc', rpc)
    assert gateway.pre('read_file', {'path': '/owner/private'}, **IDS) == {'action': 'block', 'message': 'guest_scope'}
    decision = next(body for operation, body in calls if operation == 'decide')
    assert all(decision[key] == value for key, value in IDS.items())


def test_model_request_uses_platform_catalog_and_bounded_receipt_projection_without_rewriting_history(monkeypatch):
    gateway = plugin.Gateway({'capability_tools': []})
    original = {'model': 'fixture', 'messages': [{'role': 'system', 'content': 'stable'},
        {'role': 'user', 'content': 'request'}, {'role': 'system', 'content': 'native completion'}],
        'tools': [{'type': 'function', 'function': {'name': 'delegate_task'}},
                  {'type': 'function', 'function': {'name': 'terminal'}}], 'temperature': 0.5}
    seen = []
    def rpc(operation, body=None):
        assert operation == 'model'
        seen.append(body)
        report = {'model_view': 'receipt fact',
                  'refs': [{'receipt_ref': 'receipt:exact', 'job_revision': 2}], 'deferred_count': 0}
        return {'tools': original['tools'][:1], 'report': report,
                'append': {'field': 'messages', 'message': {'role': 'system',
                    'content': 'Platform receipt facts (model summaries are claims):\n' + json.dumps(report)}}}
    monkeypatch.setattr(gateway, 'rpc', rpc)
    wire = gateway.model(request=original, api_mode='chat_completions', **IDS)['request']
    assert wire['tools'] == original['tools'][:1]
    assert wire['messages'][:-1] == original['messages']
    assert 'receipt:exact' in wire['messages'][-1]['content']
    assert wire['temperature'] == 0.5
    assert len(original['messages']) == 3 and len(original['tools']) == 2
    assert seen[0]['api_mode'] == 'chat_completions'
    assert seen[0]['tools'] == original['tools']
    assert 'messages' not in seen[0]
    assert all(seen[0][key] == value for key, value in IDS.items())


def test_documented_execution_context_is_exact_nested_and_cleared_after_failure():
    gateway = plugin.Gateway({'capability_tools': []})
    with pytest.raises(RuntimeError, match='native_tool_context_required'):
        plugin.current_call()
    nested = {**IDS, 'tool_call_id': 'inner'}
    def inner(args):
        assert plugin.current_call() == nested
        raise ValueError('tool failure')
    def outer(args):
        assert plugin.current_call() == IDS
        with pytest.raises(ValueError, match='tool failure'):
            gateway.execution(tool_name='inner', args={}, next_call=inner, **nested)
        assert plugin.current_call() == IDS
        return 'done'
    assert gateway.execution(tool_name='outer', args={}, next_call=outer, **IDS) == 'done'
    with pytest.raises(RuntimeError, match='native_tool_context_required'):
        plugin.current_call()


@pytest.mark.parametrize('mode,tools', [
    ('chat_completions', [{'type': 'function', 'function': {'name': 'delegate_task'}}]),
    ('anthropic_messages', [{'name': 'delegate_task', 'input_schema': {'type': 'object'}}]),
    ('codex_responses', [{'type': 'function', 'name': 'delegate_task', 'parameters': {'type': 'object'}}]),
])
def test_model_middleware_transports_exact_producer_mode_and_wire(monkeypatch, mode, tools):
    gateway = plugin.Gateway({'capability_tools': []})
    seen = []
    def rpc(operation, body):
        assert operation == 'model'
        seen.append(body)
        return {'tools': body['tools'], 'report': {'model_view': '', 'deferred_count': 0}, 'append': None}
    monkeypatch.setattr(gateway, 'rpc', rpc)
    carrier = 'input' if mode == 'codex_responses' else 'messages'
    for definitions in (tools, [], tools):
        original = {carrier: [{'role': 'user', 'content': 'native request'}], 'tools': definitions}
        assert gateway.model(original, api_mode=mode, **IDS)['request'] == original
        assert seen[-1]['api_mode'] == mode
        assert seen[-1]['tools'] == definitions
