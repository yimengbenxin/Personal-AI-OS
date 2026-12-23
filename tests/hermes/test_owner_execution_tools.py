"""Shipped execution skills must agree with the native delegated tool authority."""
import json
import os
import re
import subprocess
import sys
from types import SimpleNamespace

import pytest

from test_cloud_init import INTEGRATION, PRODUCT_CONFIG, cloud, home, load
from test_effect_gate import gate
from test_provider_context import native_runtime


@pytest.fixture(scope='module')
def schemas():
    source = INTEGRATION.parents[2] / '01-product-half-finished/backend/services/personal-aios-integration/src/tool-contracts.ts'
    script = ('const {enabledToolSchemas}=await import(process.argv[1]);'
              'process.stdout.write(JSON.stringify(enabledToolSchemas({memory:true,actions:true,ambient:true,'
              'visual:true,voiceprint:true,health:true,contacts:true,reminders:true,scheduled_tasks:true,places:true,movement:true,desktop_queue:true,sky_harness:true})));')
    result = subprocess.run(['node', '--input-type=module', '-e', script, source.as_uri()],
                            capture_output=True, text=True, check=True, timeout=15)
    return json.loads(result.stdout)


@pytest.fixture(params=['production', 'staging'])
def execution(request, home, monkeypatch, schemas, gate):
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools.delegate_tool_toolsets import _resolve_child_toolsets
    from tools.registry import registry
    from toolsets import TOOLSETS, resolve_toolset

    if request.param == 'staging':
        monkeypatch.setenv('PAIOS_STAGE', 'staging')
    gateway_path = home / 'gateway.json'
    product = json.loads(gateway_path.read_text())
    for key in ('enabled', 'gateway'):
        for name in ('desktop', 'owner-mac', 'ts-schedule', 'ts-sky-harness'):
            if name not in product['capability_packages'][key]:
                product['capability_packages'][key].append(name)
    gateway_path.write_text(json.dumps(product))
    (cloud.SECRETS / 'agentbay.key').write_text('synthetic-no-network')
    cloud.initialize(home, INTEGRATION, PRODUCT_CONFIG)
    config = load(home)
    token = set_hermes_home_override(home)
    monkeypatch.syspath_prepend(str(INTEGRATION.parent))
    manager = PluginManager()
    manager._discovered = True
    context = PluginContext(PluginManifest(name='execution-fixture', source='bundled'), manager)
    try:
        import personal_aios
        provider = personal_aios.PersonalAIOSProvider()
        def source_request(path, body=None, **kwargs):
            if path == '/internal/hermes/tool-contracts':
                return schemas
            return gate.provider._request(path, body)
        provider._request = source_request
        provider._gateway_request = gate.provider._gateway_request
        monkeypatch.setattr(personal_aios, 'PersonalAIOSProvider', lambda: provider)
        personal_aios.register(context)
        parent = SimpleNamespace(enabled_toolsets=config['platform_toolsets']['api_server'],
            disabled_toolsets=config['agent'].get('disabled_toolsets', []))
        enabled, disabled = _resolve_child_toolsets(parent, None, 'leaf')
        names = {name for toolset in enabled for name in resolve_toolset(toolset)}
        names -= {name for toolset in disabled for name in resolve_toolset(toolset)}
        child = SimpleNamespace(platform='subagent', _delegate_depth=1, enabled_toolsets=enabled, _skip_mcp_refresh=False,
            disabled_toolsets=disabled, tools=[{'type': 'function', 'function': {'name': name}}
                                                         for name in names],
            _memory_manager=SimpleNamespace(get_all_tool_schemas=lambda: schemas))
        platform_ts_tools = (
            {name.removeprefix('mcp__platform_ts__') for name in config['personal_aios']['capability_tools']
             if name.startswith('mcp__platform_ts__')}
            if 'platform_ts' in config['mcp_servers'] and 'platform_ts' in enabled and 'platform_ts' not in disabled
            else set())
        child.valid_tool_names = {tool['function']['name'] for tool in child.tools} | platform_ts_tools
        native_names = {name for toolset in TOOLSETS for name in resolve_toolset(toolset)}
        yield SimpleNamespace(config=config, enabled=enabled, disabled=disabled, child=child,
            native_names=native_names | {schema['name'] for schema in schemas}, registry=registry, parent=parent,
            scope=manager.scope_key)
    finally:
        manager.unload()
        reset_hermes_home_override(token)


def test_every_execution_skill_has_its_required_tools(execution):
    # Shared-memory writes and backlog/delegation management belong to the main agent.
    # send_message is an optional channel transport; the capability gateway owns send confirmation.
    main_or_optional = {'memory', 'delegate_task', 'clarify', 'send_message',
                        'kanban_create', 'kanban_list', 'kanban_show'}
    skills = [*INTEGRATION.glob('errands/*/SKILL.md'), *INTEGRATION.glob('shared-skills/*/SKILL.md')]
    missing = {}
    for path in skills:
        text = path.read_text()
        words = set(re.findall(r'\b[a-z][a-z0-9_]*\b', text))
        required = (words & execution.native_names) | set(re.findall(r'\bpaios_[a-z_]+\b', text))
        absent = required - main_or_optional - execution.child.valid_tool_names
        if absent:
            missing[str(path.relative_to(INTEGRATION))] = sorted(absent)
        for server, mentioned in [('owner_mac', 'owner_mac' in text), ('desktop', 'mcp__desktop__' in text),
                                  ('phone', any(word.startswith('phone_') for word in words)),
                                  ('mijia', path.parent.name == 'mijia')]:
            if mentioned:
                assert server in execution.config['mcp_servers'], (path, server)
                assert server in execution.enabled and server not in execution.disabled, (path, server)
    assert execution.config['mcp_servers']['owner_mac']['args'][0].startswith(
        str(INTEGRATION.parents[2] / 'capability/packages/owner-mac/'))
    assert 'mcp__owner_mac__computer_use' in execution.config['personal_aios']['capability_tools']
    assert 'computer_use' not in execution.child.valid_tool_names
    assert 'paios_sky_harness' in execution.child.valid_tool_names
    assert not missing
    assert 'memory' not in execution.child.valid_tool_names
    assert 'paios_effect_check' in execution.child.valid_tool_names
    assert ('send_message' in execution.child.valid_tool_names) == ('messaging' in execution.enabled
                                                                  and 'messaging' not in execution.disabled)


def test_wechat_execution_child_uses_the_send_capability(execution, gate, native_runtime):
    from tools.delegate_tool_toolsets import _resolve_child_toolsets
    from toolsets import resolve_toolset
    enabled, disabled = _resolve_child_toolsets(execution.parent, ['owner_mac', 'skills', 'vision', 'effects'], 'leaf')
    narrowed = {name for toolset in enabled for name in resolve_toolset(toolset)}
    narrowed -= {name for toolset in disabled for name in resolve_toolset(toolset)}
    assert 'paios_effect_check' in narrowed and 'memory' not in narrowed
    assert 'paios_effect_check' in execution.child.valid_tool_names
    handler = execution.registry.get_entry('paios_effect_check', scope=execution.scope).handler
    first = json.loads(native_runtime.execute('paios_effect_check',
        {'recipient': 'wechat:fixture_account', 'task_type': 'message.file'}, handler,
        session_id='child-one', tool_call_id='send-file-one'))
    assert first == {'revoked': True, 'recipient': 'wechat:fixture_account', 'task_type': 'message.file'}
    assert gate.calls[-1]['context'] == {'run_id': 'run-one', 'session_id': 'child-one',
                                        'tool_call_id': 'send-file-one'}
    assert gate.calls[-1]['action'] == 'revoke'
    assert gate.calls[-1]['effect'] == {'kind': 'send', 'recipient': 'wechat:fixture_account',
                                        'task_type': 'message.file', 'requested': True}
    assert not gate.prompts and not gate.records


@pytest.mark.parametrize('package_name', ['wechat-mac', 'owner-mac'])
def test_selected_mac_package_skills_can_be_loaded(tmp_path, package_name):
    package = INTEGRATION.parents[2] / 'capability/packages' / package_name / 'skills'
    (tmp_path / 'config.yaml').write_text(json.dumps({'skills': {'external_dirs': [str(package)]}}))
    script = f'from tools.skills_tool import skill_view; print(skill_view({package_name!r}))'
    result = subprocess.run([sys.executable, '-c', script], cwd=tmp_path, capture_output=True, text=True,
                            env={**os.environ, 'HERMES_HOME': str(tmp_path), 'PYTHONDONTWRITEBYTECODE': '1'}, timeout=30)
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout)
    assert loaded['success']
    assert (package / package_name / 'SKILL.md').read_text() in loaded['content']


@pytest.mark.parametrize('refusal', ['unavailable', 'unverified_owner'])
def test_wechat_child_cannot_obtain_consent_after_refusal(execution, gate, monkeypatch, refusal, native_runtime):
    if refusal == 'unavailable':
        gate.provider._request.side_effect = ConnectionError('synthetic unavailable')
    else:
        gate.owner = False
    handler = execution.registry.get_entry('paios_effect_check', scope=execution.scope).handler
    result = json.loads(native_runtime.execute('paios_effect_check',
        {'recipient': 'wechat:fixture_account', 'task_type': 'message.file'},
        handler, session_id='child-one', tool_call_id='send-file'))
    assert result['allowed'] is False
    assert not gate.records
