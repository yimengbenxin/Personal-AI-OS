"""A delegation resume must keep the conversation-only tools[] request prefix."""
import json
import copy
from types import SimpleNamespace

import pytest


from test_provider_context import native_runtime


@pytest.mark.parametrize('conversation_only,already_frozen', [(True, False), (False, False), (False, True)])
def test_resume_preserves_conversation_tools_and_keeps_execution_refresh(monkeypatch, conversation_only, already_frozen, native_runtime):
    from agent.turn_context import _refresh_mcp_tools_between_turns
    from hermes_cli import config
    from model_tools import get_tool_definitions
    from tools import mcp_tool  # noqa: F401 - the real between-turn refresh import gate
    from tools.mcp_tool_common import _core
    from tools.registry import registry

    toolset, late = 'mcp_rq139_fixture', 'mcp__rq139_fixture__late'
    monkeypatch.setattr(config, 'load_config', lambda: {
        'tools': {'tool_search': {'enabled': 'off'}},
        'personal_aios': {'delegated_toolsets': [toolset] if conversation_only else []}})
    registrations = []

    def register(name):
        previous = registry.snapshot_registration(name)
        schema = {'name': name, 'description': 'Synthetic late-discovery fixture',
                  'parameters': {'type': 'object', 'properties': {}}}
        registry.register(name=name, toolset=toolset, schema=schema,
                          handler=lambda args, **kwargs: '{}', override=True)
        registrations.append((name, registry.snapshot_registration(name), previous))

    try:
        register('clarify')
        agent = SimpleNamespace(platform='api_server', _delegate_depth=0,
                                _skip_mcp_refresh=already_frozen,
                                enabled_toolsets=[toolset], disabled_toolsets=[],
                                tools=get_tool_definitions(enabled_toolsets=[toolset], quiet_mode=True))
        # The live agent's selected registry snapshot is the input to this
        # between-turn refresh test. Admission policy is covered by the public
        # platform capability tests.
        agent.valid_tool_names = {tool['function']['name'] for tool in agent.tools}
        before_names = set(agent.valid_tool_names)
        conversation_tools = copy.deepcopy(agent.tools)
        def admitted_catalog(operation, body):
            assert operation == 'model'
            assert body['api_mode'] == 'chat_completions'
            return {'tools': conversation_tools if conversation_only else body['tools'],
                    'report': {'model_view': '', 'deferred_count': 0}, 'append': None}
        native_runtime.gateway.rpc = admitted_catalog
        before = json.dumps({'tools': agent.tools}, ensure_ascii=False, separators=(',', ':')).encode()
        assert before_names == {'clarify'}
        register(late)
        monkeypatch.setitem(_core._mcp_tool_server_names, late, 'rq139_fixture')
        for _ in range(2):  # Two later turns on the same live agent, as in delegation resume.
            _refresh_mcp_tools_between_turns(agent)
            wire = native_runtime.model_request({'tools': agent.tools}).payload
            if conversation_only or already_frozen:
                assert json.dumps({'tools': wire['tools']}, ensure_ascii=False, separators=(',', ':')).encode() == before
            else:
                assert {tool['function']['name'] for tool in wire['tools']} == {'clarify', late}
            if already_frozen:
                assert agent.valid_tool_names == before_names
            else:
                assert late in agent.valid_tool_names
                assert {tool['function']['name'] for tool in agent.tools} == {'clarify', late}
    finally:
        for registration in reversed(registrations):
            assert registry.restore_registration(*registration)
