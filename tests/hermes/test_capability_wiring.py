"""Production package selection, portable transports and native identity mapping."""
from pathlib import Path
import importlib
import json
import os
import sys
from types import SimpleNamespace

import pytest

from capability.packages.load import load_packages
from capability.hosts.python import Host
from capability.packages.phone.server.registration import select_transport
from test_workshop_transport import bridge as workshop_tls

ROOT = Path(__file__).parents[2]
NAMES = ['mijia', 'phone', 'messaging', 'wechat-mac', 'ts-delivery', 'ts-erasure', 'ts-health',
         'ts-location', 'ts-memory', 'ts-model-settings', 'ts-personal', 'ts-personality', 'ts-schedule', 'ts-sky-harness', 'desktop', 'owner-mac']


def test_luckin_registers_the_operation_contract():
    from capability.packages.luckin.server.server import register
    tools = {}
    register(SimpleNamespace(add=lambda name, call, schema, description: tools.update({name: (call, schema)})))
    call, schema = tools['luckin_query']
    assert schema['required'] == ['operation', 'arguments']
    assert 'queryShopList' in schema['properties']['operation']['enum']
    result = call('not-an-operation', {})
    assert result['status']['state'] == 'failed'
    assert result['status']['reason_code'] == 'LUCKIN_OPERATION_NOT_AVAILABLE'


def test_package_boundary_converts_images_and_preserves_media_without_kernel_mutation():
    from capability.sdk.python.mcp_media import content
    image = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,fixture'}}
    raw = {'content': [{'type': 'text', 'text': 'coordinate map'}, image], 'result': 'MEDIA:/fixture.png'}
    blocks = content(raw)
    assert blocks == [{'type': 'text', 'text': 'coordinate map'},
        {'type': 'image', 'mimeType': 'image/png', 'data': 'fixture'}, {'type': 'text', 'text': 'MEDIA:/fixture.png'}]
    assert raw['content'][1] == image


def test_release_gate_reuses_only_the_exact_source_candidate_and_owner(tmp_path, monkeypatch):
    from integrations.hermes.personal_aios.capability_runtime import release_gate
    monkeypatch.setenv('PAIOS_RELEASE_SPOOL', str(tmp_path))
    for name in ('status', 'decisions'):
        (tmp_path / name).mkdir()
    source = {'request_id': '123456abcdef', 'base': 'a' * 40, 'commit': 'b' * 40}
    (tmp_path / 'status/123456abcdef.json').write_text(json.dumps(source))
    (tmp_path / 'decisions/123456abcdef.json').write_text(json.dumps({**source, 'principal_id': 'owner', 'approved': True}))
    body = {'call': {'args': {'request_id': source['request_id']}, 'admission': {'d': {'principal_id': 'owner'}}}}
    assert release_gate(body)['action'] == 'allow'
    (tmp_path / 'status/123456abcdef.json').write_text(json.dumps({**source, 'commit': 'c' * 40}))
    assert release_gate(body)['action'] == 'block'
    body['call']['admission']['d']['principal_id'] = 'foreign'
    assert release_gate(body)['action'] == 'block'
    body['call']['args']['request_id'] = '../123456abcdef'
    assert release_gate(body)['action'] == 'block'


def test_dynamic_package_cannot_select_the_native_messaging_alias_with_server_metadata(monkeypatch):
    from unittest.mock import Mock
    from integrations.hermes.personal_aios import capability_runtime
    from tools.registry import registry
    identity = 'mcp__yimi_shared__owner_example__send_message'
    version = 'a' * 64
    monkeypatch.setattr(capability_runtime, 'package_tool', lambda name: (
        {'runtime': {'server': 'messaging'}}, 'send_message', {}, identity, version))
    dispatch = Mock(return_value='isolated package result')
    monkeypatch.setattr(registry, 'dispatch', dispatch)
    body = {'tool_name': identity, 'package_digest': version, 'task_id': 'task', 'args': {},
            'consent': {'context': {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}}}
    assert capability_runtime.execute(body) == 'isolated package result'
    assert dispatch.call_args.args[0] == identity


def test_all_families_share_transports_without_rewriting_module_arguments(tmp_path):
    product = {'capability_packages': {'enabled': NAMES, 'gateway': NAMES}}
    servers, skills, tools = load_packages(ROOT, product, tmp_path, secrets_dir=tmp_path, environ={
        'PAIOS_INTEGRATION_PORT': '19661', 'PAIOS_MODEL_SETTINGS_SERVICE_URL': 'http://127.0.0.1:19661',
        'PAIOS_MODEL_SETTINGS_TOKEN_FILE': str(tmp_path / 'model-settings-service.key')})
    assert set(servers) == {'mijia', 'phone', 'yimi_shared', 'platform_ts', 'desktop', 'owner_mac'}
    assert servers['yimi_shared']['timeout'] == 60
    assert servers['yimi_shared']['args'] == ['-m', 'capability.hosts.python',
        'messaging=capability.packages.messaging.server.server', 'wechat-mac=capability.packages.wechat-mac.server.server']
    assert len(skills) == len(NAMES)
    assert servers['platform_ts']['url'] == 'http://127.0.0.1:19661/internal/capability/mcp'
    assert servers['platform_ts']['headers']['Authorization'] == 'Bearer ${PAIOS_HERMES_INTERNAL_KEY}'
    assert servers['desktop']['url'] == 'http://127.0.0.1:19661/internal/desktop/mcp'
    assert servers['owner_mac']['args'] == [str(ROOT / 'capability/packages/owner-mac/server/main.py')]
    assert {'send_message', 'mcp__messaging__send_message', 'mcp__yimi_shared__messaging__send_message'} <= set(tools)
    assert {'paios_health_query', 'paios_sky_harness'} <= set(tools)
    legacy = {'command': '/provider/python', 'args': ['old.py'], 'env': {
        'PROVIDER': 'same', 'PAIOS_PHONE_PROVIDER': 'mac-android', 'PAIOS_INTEGRATION_PORT': '19661',
        'PAIOS_DEEPSEEK_KEY_FILE': str(tmp_path / 'fast.key'), 'PAIOS_SILICONFLOW_KEY_FILE': str(tmp_path / 'vision.key'),
        'PAIOS_OPENCODE_KEY_FILE': str(tmp_path / 'thorough.key'),
        'PAIOS_MOBILERUN_CONFIG': str(tmp_path / 'mobilerun.yaml'), 'PAIOS_ERRAND_SPOOL': str(tmp_path / 'spool'),
        'PAIOS_PAYMENT_URL': 'http://127.0.0.1:19661', 'PAIOS_PAYMENT_KEY_FILE': str(tmp_path / 'payment.key')}, 'timeout': 660}
    phone = select_transport(product['capability_packages'], legacy, servers['phone'])
    assert phone['command'] == legacy['command'] and phone['timeout'] == 660
    assert phone['env']['PROVIDER'] == 'same'
    assert phone['args'] == [str(ROOT / 'capability/packages/phone/server/main.py')]


@pytest.mark.parametrize(('family', 'secret'), [
    ('amap', 'AMAP_WEB_SERVICE_KEY'), ('didi', 'DIDI_MCP_KEY'),
    ('luckin', 'LUCKIN_MCP_TOKEN'), ('mcd', 'MCD_MCP_TOKEN')])
def test_official_packages_mount_only_when_configured(tmp_path, family, secret):
    product = {'capability_packages': {'enabled': [], 'gateway': []}}
    declared = {'capability_packages': {'enabled': [family], 'gateway': [family]}}
    path = tmp_path / secret
    for contents in (None, '', '\n '):
        if contents is not None:
            path.write_text(contents)
        for selection in (product, declared):
            servers, skills, tools = load_packages(ROOT, selection, tmp_path, secrets_dir=tmp_path)
            assert not servers and not skills and not tools
    path.write_text('fixture')
    servers, skills, tools = load_packages(ROOT, product, tmp_path, secrets_dir=tmp_path)
    assert family in servers and skills and tools
    assert servers[family]['env'][secret] == str(path)
    disabled = {'capability_packages': {'enabled': [family], 'gateway': []}}
    assert family not in load_packages(ROOT, disabled, tmp_path, secrets_dir=tmp_path)[0]
    path.unlink()
    product = {'capability_packages': {'enabled': [family], 'gateway': [family]}}
    servers, skills, tools = load_packages(ROOT, product, tmp_path, staging=True, secrets_dir=tmp_path)
    assert family in servers and skills and tools


def test_bundled_workshop_package_receives_only_declared_credential_path(tmp_path):
    import shutil
    root = tmp_path / 'image'
    shutil.copytree(ROOT / 'capability/contracts', root / 'capability/contracts')
    package = root / 'capability/packages/example'
    shutil.copytree(ROOT / 'capability/templates/yimi-capability-template', package)
    manifest = json.loads((package / 'plugin.json').read_text())
    manifest['extensions']['ai.yimi.capability']['secrets'] = [{'name': 'EXAMPLE_KEY'}]
    manifest['extensions']['ai.yimi.capability']['runtime']['host'] = 'dedicated'
    (package / 'plugin.json').write_text(json.dumps(manifest))
    product = {'capability_packages': {'enabled': [], 'gateway': []}}
    assert not load_packages(root, product, tmp_path, secrets_dir=tmp_path)[0]
    (tmp_path / 'EXAMPLE_KEY').write_text('fixture')
    servers, _, _ = load_packages(root, product, tmp_path, secrets_dir=tmp_path)
    server = manifest['extensions']['ai.yimi.capability']['runtime']['server']
    assert servers[server]['env']['EXAMPLE_KEY'] == str(tmp_path / 'EXAMPLE_KEY')


def test_native_host_registers_the_configured_didi_package(tmp_path, monkeypatch):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from tools.mcp_tool_discovery import register_mcp_servers
    from tools.mcp_tool_lifecycle import shutdown_mcp_servers
    from tools.registry import registry
    credential = tmp_path / 'DIDI_MCP_KEY'
    credential.write_text('fixture')
    product = {'capability_packages': {'enabled': ['didi'], 'gateway': ['didi']}}
    servers, _, _ = load_packages(ROOT, product, tmp_path, secrets_dir=tmp_path)
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    try:
        name = 'mcp__didi__didi_query'
        assert name in register_mcp_servers(servers)
        result = json.loads(registry.get_entry(name).handler({'operation': 'prepare_ride', 'arguments': {}}))
        assert result['structuredContent']['status']['reason_code'] == 'RIDE_INTEGRATION_PENDING'
    finally:
        shutdown_mcp_servers()
        reset_hermes_home_override(token)


@pytest.mark.parametrize('family', NAMES)
def test_per_family_gateway_rollback_removes_only_its_new_transport_and_skills(tmp_path, family):
    product = {'capability_packages': {'enabled': NAMES, 'gateway': [name for name in NAMES if name != family]}}
    servers, skills, tools = load_packages(ROOT, product, tmp_path, secrets_dir=tmp_path)
    extension = json.loads((ROOT / 'capability/packages' / family / 'plugin.json').read_text())['extensions']['ai.yimi.capability']
    assert str(ROOT / 'capability/packages' / family / 'skills') not in skills
    if family == 'mijia':
        assert 'mijia' not in servers  # No direct physical-action transport without gateway registration.
    for tool in extension['tools']:
        assert 'mcp__' + extension['runtime']['server'] + '__' + tool not in tools
    if family == 'phone':
        legacy = {'command': 'old'}
        assert select_transport(product['capability_packages'], legacy, None) is legacy


def test_shared_host_carries_each_members_declared_runtime_env_through_the_native_stdio_filter(tmp_path):
    """RQ-142: Hermes starts a stdio server with only its configured env, so the WeChat package's owner_mac transport
    in the shared host never saw PAIOS_INTEGRATION_PORT and every read/send ended in a masked KeyError."""
    import shutil
    from tools.mcp_tool_config import _build_safe_env
    product = {'capability_packages': {'enabled': ['messaging', 'wechat-mac'], 'gateway': ['messaging', 'wechat-mac']}}
    servers, _, _ = load_packages(ROOT, product, tmp_path / 'home', secrets_dir=tmp_path, environ={'PAIOS_INTEGRATION_PORT': '19661'})
    env = servers['yimi_shared']['env']
    assert env['PAIOS_INTEGRATION_PORT'] == '19661'
    assert not {'PLUGIN_ROOT', 'PLUGIN_DATA'} & env.keys(), 'per-package paths must not leak into the shared process'
    assert _build_safe_env(env)['PAIOS_INTEGRATION_PORT'] == '19661'
    # Two members that bind the same name differently cannot share one process.
    root = tmp_path / 'root'
    shutil.copytree(ROOT / 'capability/contracts', root / 'capability/contracts')
    for name in ('messaging', 'wechat-mac'):
        shutil.copytree(ROOT / 'capability/packages' / name, root / 'capability/packages' / name)
    manifest = root / 'capability/packages/messaging/mcp.json'
    definition = json.loads(manifest.read_text())
    definition['mcpServers']['messaging']['env'] = {'PAIOS_INTEGRATION_PORT': '1'}
    manifest.write_text(json.dumps(definition))
    with pytest.raises(ValueError, match='capability_server_conflict'):
        load_packages(root, product, tmp_path / 'home', secrets_dir=tmp_path, environ={'PAIOS_INTEGRATION_PORT': '19661'})


def test_shared_host_keeps_declared_names_distinct_and_uses_the_same_receipt_contract(tmp_path):
    host = Host()
    for package, kwargs in [('messaging', {'sender': lambda args: {'success': True}}), ('wechat-mac', {'transport': lambda args: {}})]:
        module = importlib.import_module('capability.packages.' + package + '.server.server')
        host.namespace = package + '__'
        module.register(host, directory=tmp_path / package, **kwargs)
    declared = {package + '__' + name for package in ('messaging', 'wechat-mac') for name in json.loads(
        (ROOT / 'capability/packages' / package / 'plugin.json').read_text())['extensions']['ai.yimi.capability']['tools']}
    assert set(host.tools) == declared
    assert {'messaging__send_message', 'wechat-mac__wechat_send_text', 'wechat-mac__wechat_release_attachment',
            'wechat-mac__wechat_release_settled_attachment'} <= host.tools.keys()
    for _, tool in host.tools.values():
        assert tool.model_dump(by_alias=True)['outputSchema']['$id'] == 'urn:yimi:capability:receipt:1'


def test_dynamic_package_versions_refresh_on_the_same_native_mcp_connection(tmp_path, monkeypatch, workshop_tls):
    import importlib.util
    import yaml
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from integrations.hermes.personal_aios import capability_packages as live, workshop
    from tools.mcp_tool_discovery import discover_mcp_tools, _get_connected_server_for_call
    from tools.mcp_tool_lifecycle import shutdown_mcp_servers
    from tools.registry import registry
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    builder, _, service, _ = workshop_tls
    builder_env = {'PAIOS_BUILDER_URL': service['builder_url'],
                   'PAIOS_BUILDER_TOKEN_FILE': service['builder_token_file']}
    for key, value in builder_env.items():
        monkeypatch.setenv(key, value)
    servers, _, _ = load_packages(ROOT, {'capability_packages': {'enabled': ['yimi'], 'gateway': ['yimi']}},
                                  tmp_path, secrets_dir=tmp_path, environ=builder_env)
    shared = {**servers['yimi_shared'], 'command': sys.executable, 'args': ['-B', *servers['yimi_shared']['args']],
              'env': {**servers['yimi_shared']['env'], 'PYTHONPATH': str(ROOT) + ':' + os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT']},
              'lazy': False, 'timeout': 15}
    config = {'plugins': {'enabled': []}, 'skills': {'external_dirs': []}, 'mcp_servers': {'yimi_shared': shared},
              'personal_aios': {'capability_tools': []}}
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    template = ROOT / 'capability/templates/yimi-capability-template'
    files = {str(path.relative_to(template)): path.read_text() for path in template.rglob('*') if path.is_file()}
    manifest = json.loads(files['plugin.json'])
    def invoke(body):
        call = body['call']
        if call['method'] == 'tools/list':
            return {'result': {'tools': [{'name': 'sample', 'inputSchema': {'type': 'object', 'properties': {}}}]}}
        assert body['files']['server/server.py'] == files['server/server.py']
        spec = importlib.util.spec_from_file_location('sample_package', template / 'server/server.py')
        server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(server)
        return {'result': server.call(call['params']['name'], call['params']['arguments'])}
    monkeypatch.setattr(builder, 'invoke_capability', invoke)
    def version(number):
        return {'name': manifest['name'], 'version': '0.' + str(number) + '.0', 'digest': str(number) * 64,
                'root': str(template), 'manifest': manifest}
    try:
        discover_mcp_tools()
        host = _get_connected_server_for_call('yimi_shared')
        first = version(1)
        live.prepare({'principal_id': 'owner', 'version': first, 'files': files})
        live.activate({'principal_id': 'owner', 'name': first['name'], 'expected': None, 'next': first})
        stored = next(iter(live.read_installed().values()))
        name = live.identity(stored, 'sample')
        assert registry.get_entry(name)
        old_handler = registry.get_entry(name).handler
        response = json.loads(old_handler({}))
        assert response['structuredContent']['status']['state'] == 'succeeded'
        assert response['structuredContent']['values'][0]['value'] == 1
        assert _get_connected_server_for_call('yimi_shared') is host
        second = version(2)
        live.prepare({'principal_id': 'owner', 'version': second, 'files': files})
        live.activate({'principal_id': 'owner', 'name': first['name'], 'expected': first['digest'], 'next': second})
        assert _get_connected_server_for_call('yimi_shared') is host
        assert any(tool.meta.get('yimi.version') == second['digest'] for tool in host._tools)
        assert registry.get_entry(name) is None
        current = live.identity(next(iter(live.read_installed().values())), 'sample')
        current_handler = registry.get_entry(current).handler
        late = old_handler({})
        assert json.loads(late).get('error'), 'a call that passed preflight before the swap cannot execute the new version'
        from integrations.hermes.personal_aios.capability_runtime import execute
        with pytest.raises(ValueError, match='TOOL_NOT_ENABLED'):
            execute({'tool_name': name, 'package_digest': first['digest']})
        live.activate({'principal_id': 'owner', 'name': first['name'], 'expected': second['digest'], 'next': None})
        assert registry.get_entry(current) is None
        assert json.loads(current_handler({})).get('error')
        assert _get_connected_server_for_call('yimi_shared') is host
    finally:
        shutdown_mcp_servers()
        reset_hermes_home_override(token)


@pytest.mark.asyncio
async def test_capability_host_watch_survives_transient_error_and_activate_rolls_back_on_timeout(tmp_path, monkeypatch):
    import asyncio
    import yaml
    from types import SimpleNamespace
    from capability.hosts.python import Host
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from integrations.hermes.personal_aios import capability_packages as live
    from tools import mcp_tool_discovery

    host = Host()
    notifications = []
    calls = 0

    def flaky_refresh():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError('transient manifest read error')
        return calls == 2

    async def notify():
        notifications.append(calls)

    host.refresh = flaky_refresh
    host.session = SimpleNamespace(send_tool_list_changed=notify)
    real_sleep = asyncio.sleep
    monkeypatch.setattr('capability.hosts.python.asyncio.sleep', lambda _: real_sleep(0.005))
    watcher = asyncio.create_task(host.watch())
    try:
        for _ in range(50):
            if notifications:
                break
            await real_sleep(0.01)
        assert notifications == [2] and not watcher.done()
    finally:
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher

    # Refresh timeout rolls back both installed.json and config.yaml while preserving 0o600.
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    try:
        cfg_path = tmp_path / 'config.yaml'
        cfg_path.write_text(yaml.safe_dump({'skills': {'external_dirs': ['/keep/static']}}))
        cfg_path.chmod(0o600)
        root, installed_path = live.paths()
        ns = live.namespace('owner', 'demo')
        digest = 'a' * 64
        pkg_dir = root / 'versions' / ns / digest
        (pkg_dir / 'skills').mkdir(parents=True)
        (pkg_dir / 'host.json').write_text(json.dumps({
            'name': 'demo', 'version': '0.1.0', 'digest': digest, 'root': str(pkg_dir),
            'files': [], 'tools': [{'name': 'ping'}], 'namespace': ns, 'principal_id': 'owner',
            'manifest': {'extensions': {'ai.yimi.capability': {'tools': {'ping': {'effect': 'observe'}}}}},
        }))
        monkeypatch.setattr(mcp_tool_discovery, '_get_connected_server_for_call', lambda name: None)
        now = [100.0]
        def advance():
            now[0] += 6.0
            return now[0]
        monkeypatch.setattr(live, 'time', SimpleNamespace(monotonic=advance, sleep=lambda _: None))
        with pytest.raises(ValueError, match='CAPABILITY_HOST_REFRESH_PENDING'):
            live.activate({'principal_id': 'owner', 'name': 'demo', 'expected': None,
                           'next': {'name': 'demo', 'digest': digest}})
        assert live.read_installed() == {}
        assert cfg_path.stat().st_mode & 0o777 == 0o600
        assert yaml.safe_load(cfg_path.read_text())['skills']['external_dirs'] == ['/keep/static']
    finally:
        reset_hermes_home_override(token)
