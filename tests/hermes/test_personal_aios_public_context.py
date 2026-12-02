"""Personal-AIOS consumers use only Hermes' public native-call context."""
import builtins
import importlib
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace

import pytest


IDS = {
    'session_id': 'native-session',
    'task_id': 'native-task',
    'turn_id': 'native-turn',
    'tool_call_id': 'native-call',
    'api_request_id': 'native-attempt',
}


def test_loaded_profile_plugins_share_current_call_without_crossing_nested_calls(tmp_path, monkeypatch):
    from hermes_cli import plugins
    from hermes_cli.middleware import run_tool_execution_middleware
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from integrations.hermes.personal_aios.call_context import tool_context
    from integrations.hermes.yimi_call_context import current_call

    monkeypatch.setenv('HERMES_BUNDLED_PLUGINS', str(tmp_path / 'empty'))
    monkeypatch.delenv('HERMES_ENABLE_PROJECT_PLUGINS', raising=False)
    monkeypatch.chdir(tmp_path)
    managers, calls = [], []
    provider = SimpleNamespace(_gateway_request=lambda operation, body:
                               calls.append((operation, body)) or {'context': body})
    try:
        for name in ('owner', 'builder'):
            home = tmp_path / name
            (home / 'plugins').mkdir(parents=True)
            (home / 'plugins/yimi_gateway').symlink_to(
                Path(__file__).parents[2] / 'integrations/hermes/yimi_gateway', target_is_directory=True)
            (home / 'config.yaml').write_text('plugins:\n  enabled: [yimi-gateway]\n')
            token = set_hermes_home_override(home)
            try:
                manager = plugins.PluginManager(scope_key=str(home))
                managers.append(manager)
                manager.discover_and_load()
            finally:
                reset_hermes_home_override(token)
        active = [managers[0]]
        monkeypatch.setattr(plugins, '_delivery_manager', lambda: active[0])
        inner_ids = {**IDS, 'task_id': 'build-task', 'tool_call_id': 'build-call'}

        def outer(args):
            assert tool_context(provider)['context'] == IDS
            active[0] = managers[1]
            try:
                result = run_tool_execution_middleware('fixture', {}, lambda _: tool_context(provider), **inner_ids)
            finally:
                active[0] = managers[0]
            assert result['context'] == inner_ids
            return tool_context(provider)

        assert run_tool_execution_middleware('fixture', {}, outer, **IDS)['context'] == IDS
        assert calls == [('tool-context', IDS), ('tool-context', inner_ids), ('tool-context', IDS)]
        with pytest.raises(RuntimeError, match='native_tool_context_required'):
            current_call()
    finally:
        for manager in managers:
            manager.unload()


def test_provider_prefetch_uses_profile_gateway_and_never_reads_local_memory(monkeypatch, tmp_path):
    from integrations.hermes.personal_aios import PersonalAIOSProvider

    memories = tmp_path / 'memories'
    memories.mkdir()
    for name in ('USER.md', 'MEMORY.md', 'PERSONALITY.md'):
        (memories / name).write_text('synthetic local memory')
    provider = object.__new__(PersonalAIOSProvider)
    provider.profile = 'default'
    provider.profile_home = tmp_path
    requests = []
    provider._gateway_request = lambda operation, body: (
        requests.append((operation, body)) or {'context': 'server-owned turn context'})
    scope = ModuleType('gateway.run_scope')
    scope.current_scope = lambda: 'owner'
    session = ModuleType('gateway.session_context')
    session.current_api_run_conversation = lambda: None
    gateway_package = importlib.import_module('gateway')
    monkeypatch.setattr(gateway_package, 'run_scope', scope, raising=False)
    monkeypatch.setattr(gateway_package, 'session_context', session, raising=False)
    monkeypatch.setitem(sys.modules, 'gateway.run_scope', scope)
    monkeypatch.setitem(sys.modules, 'gateway.session_context', session)

    imports, local_reads = [], []
    real_import, real_read_text = builtins.__import__, Path.read_text

    def tracked_import(name, *args, **kwargs):
        if name in {'gateway.run_scope', 'gateway.session_context'}:
            imports.append(name)
        return real_import(name, *args, **kwargs)

    def tracked_read_text(path, *args, **kwargs):
        if path.is_relative_to(tmp_path):
            local_reads.append(str(path.relative_to(tmp_path)))
        return real_read_text(path, *args, **kwargs)

    monkeypatch.setattr(builtins, '__import__', tracked_import)
    monkeypatch.setattr(Path, 'read_text', tracked_read_text)
    result = PersonalAIOSProvider.prefetch(provider, 'query', session_id='native-session')

    assert imports == [], f'private imports attempted: {imports}'
    assert local_reads == [], f'profile-local memory reads attempted: {local_reads}'
    assert requests == [('prefetch', {'session_id': 'native-session', 'input': 'query'})]
    assert result == 'server-owned turn context'


def test_tool_context_forwards_only_explicit_public_ids_and_returns_full_response(monkeypatch):
    gateway = importlib.import_module('integrations.hermes.yimi_call_context')
    context_calls = []
    if hasattr(gateway, 'current_call'):
        monkeypatch.setattr(gateway, 'current_call', lambda: context_calls.append('unexpected') or {})
    from integrations.hermes.personal_aios import call_context

    response = {'context': 'admitted context', 'scope': 'owner', 'grant_toolsets': ['memory'],
                'is_child': False, 'origin': {'kind': 'owner'}}
    requests = []
    provider = SimpleNamespace(_gateway_request=lambda operation, body:
                               requests.append((operation, body)) or response)
    explicit = {**IDS, 'model_supplied_identity': 'ignored'}

    result = call_context.tool_context(provider, explicit)

    assert requests == [('tool-context', IDS)]
    assert result is response
    assert context_calls == []


def test_nested_dispatch_uses_model_tools_with_fresh_public_call_identity(monkeypatch):
    gateway = importlib.import_module('integrations.hermes.yimi_call_context')
    model_tools = importlib.import_module('model_tools')
    monkeypatch.setattr(gateway, 'current_call', lambda: dict(IDS), raising=False)
    calls = []
    monkeypatch.setattr(model_tools, 'handle_function_call',
                        lambda name, args, **kwargs: calls.append((name, args, kwargs)) or 'native result')
    from integrations.hermes.personal_aios import call_context

    real_import = builtins.__import__

    def forbid_private_dispatch(name, *args, **kwargs):
        if name == 'tools.personal_aios_dispatch':
            raise AssertionError('private nested dispatch must not be imported')
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, '__import__', forbid_private_dispatch)
    result = call_context.dispatch_nested_tool('nested_tool', {'value': 'synthetic'})

    assert result == 'native result'
    assert len(calls) == 1
    name, args, call = calls[0]
    assert (name, args) == ('nested_tool', {'value': 'synthetic'})
    assert set(call) == set(IDS)
    assert {key: call[key] for key in IDS if key != 'tool_call_id'} == {
        key: value for key, value in IDS.items() if key != 'tool_call_id'}
    assert call['tool_call_id'] and call['tool_call_id'] != IDS['tool_call_id']
