"""Product tools use native registry inheritance, independent of built-in memory."""
import json
from types import SimpleNamespace

import pytest


NAMES = {'paios_open_reply', 'paios_senses', 'paios_navigate', 'paios_payment'}


@pytest.mark.parametrize('narrowed', [False, True])
def test_registered_platform_tools_follow_actual_native_child_selection_and_refresh(tmp_path, monkeypatch, narrowed):
    from integrations.hermes import personal_aios
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    from run_agent import AIAgent
    from tools.delegate_tool import _build_child_agent
    from tools.mcp_tool_agent import refresh_agent_mcp_tools
    from tools.registry import registry

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.delenv('PAIOS_WORKSHOP_HOST', raising=False)
    (tmp_path / 'config.yaml').write_text(
        'tools:\n  tool_search:\n    enabled: "off"\n'
        'plugins:\n  entries:\n    personal_aios:\n      allow_tool_override: true\n')
    schemas = [{'name': name, 'description': name,
                'parameters': {'type': 'object', 'properties': {}}} for name in sorted(NAMES)]
    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, 'get_tool_schemas', lambda self: schemas)
    calls = []

    def execute(self, name, args, **kwargs):
        calls.append((name, args))
        return json.dumps({'name': name, 'args': args})

    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, 'handle_tool_call', execute)
    manager = PluginManager()
    manager._discovered = True
    monkeypatch.setattr(plugins, '_delivery_manager', lambda: manager)
    monkeypatch.setattr(plugins, '_plugin_manager', manager)
    monkeypatch.setattr(plugins, '_plugin_managers_by_home', {tmp_path.resolve(): manager})
    context = PluginContext(PluginManifest(name='personal_aios', source='user'), manager)
    parent = child = None
    try:
        personal_aios.register(context)
        assert all((entry := registry.get_entry(name, scope=manager.scope_key)) is not None and entry.toolset == 'personal_aios'
                   for name in NAMES), \
            'platform schemas must use public registry registration before child construction'
        parent = AIAgent(api_key='synthetic', base_url='http://127.0.0.1:9/v1', provider='custom',
            api_mode='chat_completions', model='fixture', session_id='parent', platform='api_server',
            quiet_mode=True, skip_context_files=True, skip_memory=True, save_trajectories=False,
            enabled_toolsets=['personal_aios', 'web'])
        assert NAMES <= parent.valid_tool_names
        child = _build_child_agent(task_index=0, goal='Synthetic platform operation', context=None,
            toolsets=['web'] if narrowed else None, model=None, max_iterations=4, task_count=1,
            parent_agent=parent)
        assert 'memory' in child.disabled_toolsets
        assert child._memory_enabled is False and child._user_profile_enabled is False
        for refresh in [False, True]:
            if refresh:
                refresh_agent_mcp_tools(child, preserve_prefix=True)
            assert 'memory' not in child.valid_tool_names
            if narrowed:
                assert not (NAMES & child.valid_tool_names)
            else:
                assert NAMES <= child.valid_tool_names
                for name in sorted(NAMES):
                    result = json.loads(child._invoke_tool(name, {'action': 'request'}, 'native-task'))
                    assert result == {'name': name, 'args': {'action': 'request'}}
        assert len(calls) == (0 if narrowed else 2 * len(NAMES))
    finally:
        if child is not None:
            child.close()
        if parent is not None:
            parent.close()
        manager.unload()


def test_disabled_memory_still_withholds_unregistered_memory_provider_tools(tmp_path, monkeypatch):
    from agent.memory_manager import inject_memory_provider_tools
    from tools.mcp_tool_agent import refresh_agent_mcp_tools

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    child = SimpleNamespace(tools=[], valid_tool_names=set(), enabled_toolsets=[],
        disabled_toolsets=['memory'], _memory_manager=SimpleNamespace(
            get_all_tool_schemas=lambda: [{'name': 'unregistered_provider_tool'}]),
        _delegate_depth=1, side_agent=True, platform='subagent')
    assert inject_memory_provider_tools(child) == 0
    refresh_agent_mcp_tools(child, preserve_prefix=True)
    assert not child.valid_tool_names


@pytest.mark.parametrize('platform', ['api_server', 'api_server_background', 'cron'])
def test_native_mcp_selection_uses_configured_names_and_no_mcp_not_product_flags(platform):
    from hermes_cli.tools_config import _get_platform_tools

    config = {'mcp_servers': {'fixture-a': {'command': 'fixture'}, 'fixture-b': {'command': 'fixture'}},
              'personal_aios': {'delegated_toolsets': True}, 'platform_toolsets': {platform: ['web']}}
    assert {'fixture-a', 'fixture-b'} <= _get_platform_tools(config, platform)
    config['platform_toolsets'][platform] = ['web', 'fixture-a']
    assert _get_platform_tools(config, platform) & {'fixture-a', 'fixture-b'} == {'fixture-a'}
    config['platform_toolsets'][platform] = ['web', 'no_mcp']
    assert not (_get_platform_tools(config, platform) & {'fixture-a', 'fixture-b'})
