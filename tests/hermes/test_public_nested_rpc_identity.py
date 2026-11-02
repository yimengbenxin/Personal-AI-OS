"""Unmodified native execute_code RPC calls inherit only their active public call."""
import importlib.util
import json
from pathlib import Path

import pytest


IDS = ('session_id', 'task_id', 'turn_id', 'api_request_id', 'tool_call_id')


@pytest.fixture
def native_gateway(tmp_path, monkeypatch):
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    source = Path(__file__).parents[2] / 'integrations/hermes/yimi_gateway/__init__.py'
    spec = importlib.util.spec_from_file_location('nested_rpc_gateway', source)
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    manager = PluginManager()
    manager._discovered = True
    monkeypatch.setattr(plugins, '_delivery_manager', lambda: manager)
    monkeypatch.setattr(plugins, '_plugin_manager', manager)
    monkeypatch.setattr(plugins, '_plugin_managers_by_home', {tmp_path.resolve(): manager})
    context = PluginContext(PluginManifest(name='nested-rpc-fixture', source='user'), manager)
    events = []

    def rpc(self, operation, body=None):
        if operation == 'catalog':
            return {'tools': ['fixture_nested']}
        events.append((operation, dict(body)))
        if operation == 'decide':
            return {'action': 'allow'} if all(body.get(key) for key in IDS) and body['task_id'] != 'foreign-task' \
                else {'action': 'block', 'message': 'bound native identity required'}
        if operation == 'receipt':
            return {'model_view': body['result']}
        return {}

    monkeypatch.setattr(plugin.Gateway, 'rpc', rpc)
    monkeypatch.setattr(context, 'get_config', lambda key: ['fixture_nested'] if key == 'capability_tools' else None)
    plugin.register(context)
    try:
        yield context, plugin, events
    finally:
        manager.unload()


def test_partial_rpc_identity_follows_each_native_cell_and_restores_outer_after_failure(native_gateway):
    from model_tools import handle_function_call
    from tools.code_execution_rpc import _default_dispatch
    from tools.code_kernel import CellAuthority

    context, plugin, events = native_gateway
    handled, parents, retired = [], [], []

    def nested(args, **kwargs):
        call = plugin.current_call()
        handled.append((dict(args), call))
        if args.get('fail'):
            raise ValueError('synthetic nested failure')
        return json.dumps({'cell': args['cell'], 'ids': call})

    def outer(args, **kwargs):
        parent = plugin.current_call()
        parents.append(parent)
        cell = CellAuthority(parent['task_id'])
        try:
            for dispatch in [_default_dispatch(parent['task_id']), cell.dispatch]:
                result = json.loads(dispatch('fixture_nested', {'cell': args['cell']}))
                assert result.get('cell') == args['cell'], result
                assert plugin.current_call() == parent
            failed = json.loads(cell.dispatch('fixture_nested', {'cell': args['cell'], 'fail': True}))
            assert 'synthetic nested failure' in failed['error']
            assert plugin.current_call() == parent
            refused = json.loads(_default_dispatch('foreign-task')('fixture_nested', {'cell': 'foreign'}))
            assert 'error' in refused
            assert plugin.current_call() == parent
        finally:
            cell.retire()
            retired.append(cell)
        return json.dumps({'cell': args['cell']})

    schema = {'description': 'Synthetic RPC fixture', 'parameters': {'type': 'object', 'properties': {}}}
    context.register_tool('fixture_nested', 'nested-fixture', schema, nested)
    context.register_tool('fixture_outer', 'nested-fixture', schema, outer)
    for cell in ['first', 'second']:
        parent = dict(session_id='native-session', task_id='native-task', turn_id='turn-' + cell,
                      api_request_id='attempt-' + cell, tool_call_id='outer-' + cell)
        assert json.loads(handle_function_call('fixture_outer', {'cell': cell}, **parent)) == {'cell': cell}
        with pytest.raises(RuntimeError, match='native_tool_context_required'):
            plugin.current_call()
    assert len(handled) == 6
    calls = [call for _, call in handled]
    assert len({call['tool_call_id'] for call in calls}) == len(calls)
    for args, call in handled:
        parent = parents[0 if args['cell'] == 'first' else 1]
        assert {key: call[key] for key in IDS if key != 'tool_call_id'} == \
               {key: parent[key] for key in IDS if key != 'tool_call_id'}
        assert call['tool_call_id'] != parent['tool_call_id']
        for operation in ['decide', 'receipt', 'observe']:
            rows = [row for name, row in events if name == operation and row['tool_name'] == 'fixture_nested'
                    and row['tool_call_id'] == call['tool_call_id']]
            assert rows, (operation, call, events)
            assert all({key: row[key] for key in IDS} == call for row in rows)
    for authority in retired:
        assert 'retired' in json.loads(authority.dispatch('fixture_nested', {'cell': 'late'}))['error']
    assert len(handled) == 6


def test_unbound_partial_rpc_never_reaches_handler(native_gateway):
    from tools.code_execution_rpc import _default_dispatch
    from tools.code_kernel import CellAuthority

    context, plugin, events = native_gateway
    calls = []
    context.register_tool('fixture_nested', 'nested-fixture',
        {'description': 'Unbound fixture', 'parameters': {'type': 'object', 'properties': {}}},
        lambda args, **kwargs: calls.append(args) or '{}')
    for dispatch in [_default_dispatch('native-task'), CellAuthority('native-task').dispatch]:
        assert 'error' in json.loads(dispatch('fixture_nested', {'cell': 'unbound'}))
    assert calls == []
    with pytest.raises(RuntimeError, match='native_tool_context_required'):
        plugin.current_call()


def test_explicit_complete_identity_is_authoritative_inside_an_outer_call(native_gateway):
    from model_tools import handle_function_call

    context, plugin, events = native_gateway
    explicit = dict(session_id='explicit-session', task_id='explicit-task', turn_id='explicit-turn',
                    api_request_id='explicit-attempt', tool_call_id='explicit-call')
    parent = dict(session_id='outer-session', task_id='outer-task', turn_id='outer-turn',
                  api_request_id='outer-attempt', tool_call_id='outer-call')
    seen = []

    def nested(args, **kwargs):
        seen.append(plugin.current_call())
        return '{}'

    def outer(args, **kwargs):
        assert plugin.current_call() == parent
        assert json.loads(handle_function_call('fixture_nested', {}, **explicit)) == {}
        assert plugin.current_call() == parent
        return '{}'

    schema = {'description': 'Explicit identity fixture', 'parameters': {'type': 'object', 'properties': {}}}
    context.register_tool('fixture_nested', 'nested-fixture', schema, nested)
    context.register_tool('fixture_outer', 'nested-fixture', schema, outer)
    assert json.loads(handle_function_call('fixture_outer', {}, **parent)) == {}
    assert seen == [explicit]
    rows = [row for name, row in events if name == 'decide' and row['tool_name'] == 'fixture_nested']
    assert [{key: row[key] for key in IDS} for row in rows] == [explicit]
