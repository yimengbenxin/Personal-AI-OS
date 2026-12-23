"""Package contracts, shared MCP wire and the unchanged native messaging engine."""
import asyncio
import importlib
import json
import os
from pathlib import Path
import sys
from unittest.mock import Mock

import jsonschema
import pytest
import yaml

from capability.hosts.python import Host
from capability.packages.messaging.server.delivery import Delivery
from capability.packages.messaging.server.receipt import mapped
from capability.packages.messaging.server.server import prepare, register

ROOT = Path(__file__).parents[2]
CONTRACTS = ROOT / 'capability/contracts'
SCHEMA = json.loads((CONTRACTS / 'receipt.v1.schema.json').read_text())
PACKAGES = ROOT / 'capability/packages'


@pytest.fixture(autouse=True)
def home(monkeypatch, tmp_path):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    yield tmp_path
    reset_hermes_home_override(token)


@pytest.mark.parametrize('package', ['messaging', 'wechat-mac'])
def test_manifest_and_tool_inventory(package, tmp_path):
    plugin = json.loads((PACKAGES / package / 'plugin.json').read_text())
    jsonschema.validate(plugin, json.loads((CONTRACTS / 'upstream/plugin-1.0.0.schema.json').read_text()))
    extension = plugin['extensions']['ai.yimi.capability']
    jsonschema.validate(extension, json.loads((CONTRACTS / 'manifest.v1.schema.json').read_text()))
    host = Host()
    server = importlib.import_module(f'capability.packages.{package}.server.server')
    if package == 'messaging':
        server.register(host, sender=Mock(return_value={'success': True}), directory=tmp_path)
    else:
        server.register(host, transport=Mock(), directory=tmp_path)
    assert set(host.tools) == set(extension['tools'])
    assert extension['runtime']['host'] == 'shared'
    for _, tool in host.tools.values():
        assert tool.output_schema == SCHEMA
        assert 'effect' not in tool.input_schema['properties']
        assert 'requested' not in tool.input_schema['properties']
        assert 'owner_requested' in tool.input_schema['properties']


CASES = yaml.safe_load((PACKAGES / 'messaging/tests/contract.yaml').read_text())['fixtures']
WECHAT_CASES = yaml.safe_load((PACKAGES / 'wechat-mac/tests/contract.yaml').read_text())['fixtures']


@pytest.mark.parametrize('fixture', CASES, ids=lambda fixture: fixture['name'])
def test_native_shapes_match_real_adapter_contract(fixture, tmp_path):
    sender = Mock(return_value=fixture['native'])
    delivery = Delivery(tmp_path / 'execution.sqlite', sender)
    body = delivery.invoke(idempotency_key='frozen-call', **fixture['args'])
    jsonschema.validate(body, SCHEMA)
    assert body['status']['state'] == fixture['state']
    assert body.get('novelty') is None
    if body['effects']:
        assert body['effects'][0]['verification'] == 'service_ack'
    if fixture['state'] == 'unknown':
        assert body['next']['retry'] == 'after_check' and body['next']['check_with'] == 'message_status'


def test_acknowledged_send_omits_recipient_read_unknown_but_partial_keeps_it():
    args = {'target': 'email:fixture@example.com', 'action': 'send'}
    success = mapped({'success': True}, args)
    assert success['status']['state'] == 'succeeded'
    assert not {'recipient_delivery', 'recipient_read'} & {row['about'] for row in success['unknowns']}
    partial = mapped({'partial_success': True}, args)
    assert partial['status']['state'] == 'partial'
    assert 'recipient_read' in {row['about'] for row in partial['unknowns']}


def test_frozen_delivery_idempotency_survives_new_process_and_rejects_changed_args(tmp_path):
    sender = Mock(return_value={'success': True, 'message_id': 'fixture-id'})
    path = tmp_path / 'calls.sqlite'
    call = {'target': 'email:fixture@example.com', 'message': '冻结正文'}
    first = Delivery(path, sender).invoke(idempotency_key='original', **call)
    assert Delivery(path, sender).invoke(idempotency_key='original', **call) == first
    assert Delivery(path, sender).status('original') == first
    changed = Delivery(path, sender).invoke(idempotency_key='original', **{**call, 'message': '改正文'})
    assert changed['status']['reason_code'] == 'IDEMPOTENCY_CONFLICT'
    sender.assert_called_once_with(call)


@pytest.mark.parametrize('native,state', [
    ({'success': True, 'outcome': 'failed'}, 'succeeded'),
    ({'partial_success': True, 'outcome': 'sent'}, 'partial'),
    ({'outcome': 'sent'}, 'unknown'),
])
def test_messaging_public_tool_keeps_transport_ack_semantics_with_incidental_native_screen_fields(native, state, tmp_path):
    host = Host()
    register(host, sender=Mock(return_value={**native, 'contact_proof': {'unrelated': 'transport metadata'}}), directory=tmp_path)
    send, _ = host.tools['send_message']
    result = send(idempotency_key='incidental-outcome', target='email:fixture@example.com', message='fixture')
    jsonschema.validate(result, SCHEMA)
    assert result['status']['state'] == state
    assert result['content'] == []
    assert not any(row['about'] == 'contact_proof' for row in result['unknowns'])
    if result['effects']:
        assert result['effects'][0]['verification'] == 'service_ack'


def test_timeout_and_interrupted_claim_never_send_twice(tmp_path):
    sender = Mock(side_effect=TimeoutError('private detail'))
    delivery = Delivery(tmp_path / 'calls.sqlite', sender)
    args = {'target': 'email:fixture@example.com', 'message': 'fixture'}
    result = delivery.invoke(idempotency_key='timeout', **args)
    assert result['status']['state'] == 'unknown'
    assert delivery.invoke(idempotency_key='timeout', **args) == result
    assert 'private detail' not in json.dumps(result)
    sender.assert_called_once()


def test_execution_connections_close_without_waiting_for_garbage_collection(tmp_path,monkeypatch):
    from capability.packages.messaging.server import delivery as module
    import sqlite3
    connections=[];connect=sqlite3.connect
    class Observed(sqlite3.Connection):
        closed=False
        def close(self):
            self.closed=True
            super().close()
    def tracked(*args,**kw):
        db=connect(*args,**kw,factory=Observed);connections.append(db);return db
    monkeypatch.setattr(module.sqlite3,'connect',tracked)
    delivery=Delivery(tmp_path/'calls.sqlite',Mock(return_value={'success':True}))
    for index in range(20):
        delivery.invoke(idempotency_key=str(index),target='email:fixture@example.com',message='fixture')
        delivery.status(str(index))
        assert all(db.closed for db in connections)


def test_python_receipt_sdk_masks_declared_package_credentials(tmp_path, monkeypatch):
    from capability.sdk.python.yimi_receipt import succeeded, to_mcp_result, value
    known = 'sk-' + 'synthetic_canary_3141592653589793'
    unknown = 'synthetic_credential_2718281828459045'
    key = tmp_path / 'agentbay.key'
    key.write_text(unknown)
    monkeypatch.setenv('API_SERVER_KEY', known)
    monkeypatch.setenv('PAIOS_AGENTBAY_KEY_FILE', str(key))
    body = succeeded(values=[value('public', 'public-observation', 'text', 'observed', 'fixture', '2026-10-24T00:00:00Z'),
                             value('known', known, 'text', 'observed', 'fixture', '2026-10-24T00:00:00Z'),
                             value('unknown', unknown, 'text', 'observed', 'fixture', '2026-10-24T00:00:00Z')])
    result = to_mcp_result(body, summary=known + ' ' + unknown)
    wire = json.dumps(result)
    assert 'public-observation' in wire
    assert all(secret not in wire for secret in (known, unknown))
    assert unknown in json.dumps(body), 'source receipt is not mutated'


@pytest.mark.parametrize('target', ['telegram:12345678', 'email:fixture@example.com', 'slack:U12345678'])
def test_package_preparation_reuses_legacy_resolver_and_first_send_scope(target):
    from integrations.hermes.personal_aios.effects import prepare_message
    args = {'target': target, 'message': '原文', 'owner_requested': True}
    pinned, effect = prepare(args)
    legacy_args, legacy_effect = prepare_message({**args, 'action': 'send'}, True)
    assert effect == legacy_effect
    assert pinned['target'] == legacy_args['target']
    assert 'owner_requested' not in pinned


@pytest.mark.parametrize('target', ['', 'email:昵称', 'telegram:妈妈', 'dingtalk:12345678'])
def test_invalid_or_unattested_recipient_still_refused(target):
    with pytest.raises(ValueError):
        prepare({'target': target, 'message': 'fixture', 'owner_requested': True})


@pytest.mark.parametrize('tool', ['wechat_send_text', 'wechat_send_file', 'wechat_reply'])
def test_wechat_builds_one_structured_operation_and_does_not_invent_delivery(tool, tmp_path):
    server = importlib.import_module('capability.packages.wechat-mac.server.server')
    transport = Mock(return_value={'returncode': 0, 'output': '{"posted":true}'})
    host = Host();server.register(host, transport=transport, directory=tmp_path)
    content = {'path': '/tmp/fixture.pdf'} if tool == 'wechat_send_file' else {'text': 'literal $(false); 中文'}
    args = {**content, 'recipient': 'wechat:id:fixture-account',
            'context': {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}, 'idempotency_key': 'frozen'}
    if tool == 'wechat_send_file':
        args['preparation_id'] = 'c' * 64
    body = host.tools[tool][0](**args)
    assert body['status']['state'] == 'unknown'
    assert body['next']['check_with'] == 'wechat_read_recent'
    operation = transport.call_args.args[0]
    assert operation == {'target': args['recipient'], 'operation': 'message.file' if tool == 'wechat_send_file' else 'message.text',
                         'content': {**content, **({'preparation_id': args['preparation_id']} if tool == 'wechat_send_file' else {})},
                         'context': args['context'], 'device_id': ''}
    assert host.tools[tool][0](**args) == body
    transport.assert_called_once()
    jsonschema.validate(body, SCHEMA)


def test_wechat_send_refused_before_transport_is_failed_not_an_unknown_delivery(tmp_path):
    """A platform refusal or an SSH session that never connected sent nothing; only a started batch is uncertain."""
    from integrations.hermes.personal_aios.owner_mac import OwnerMacUnbound
    from tools.environments.base import EnvironmentConnectionError
    server = importlib.import_module('capability.packages.wechat-mac.server.server')
    transport = Mock(side_effect=OwnerMacUnbound('OWNER_MAC_UNAVAILABLE'))
    host = Host();server.register(host, transport=transport, directory=tmp_path)
    send = host.tools['wechat_send_text'][0]
    args = {'text': 'fixture', 'recipient': 'wechat:id:fixture-account',
            'context': {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}, 'idempotency_key': 'paused'}
    body = send(**args)
    assert (body['status']['state'], body['status']['reason_code']) == ('failed', 'OWNER_MAC_UNAVAILABLE')
    assert not body['effects'] and body['next']['retry'] == 'forbidden'
    jsonschema.validate(body, SCHEMA)
    assert send(**args) == body and transport.call_count == 1, 'the recorded refusal is replayed, never re-executed'
    transport.side_effect = EnvironmentConnectionError('ssh refused')
    body = send(**{**args, 'idempotency_key': 'unreachable'})
    assert (body['status']['state'], body['status']['reason_code']) == ('failed', 'OWNER_MAC_UNREACHABLE')
    transport.side_effect = None
    transport.return_value = {'returncode': 255, 'output': ''}
    assert send(**{**args, 'idempotency_key': 'started'})['status']['state'] == 'unknown'


@pytest.mark.parametrize('backend', ['real', 'fake'])
@pytest.mark.parametrize('fixture', WECHAT_CASES, ids=lambda row:row['name'])
def test_wechat_contract_runs_against_real_adapter_and_fake(backend,fixture,tmp_path):
    host=Host()
    module=importlib.import_module(f'capability.packages.wechat-mac.{"server" if backend=="real" else "fake"}.server')
    if backend=='real':
        module.register(host,transport=Mock(return_value=fixture.get('native', {'returncode':0,'output':
            '{"ok":true,"content_exposed":true,"windows":[{"content_exposed":true,"chat_titles":["fixture"]}]}'})),
            open_transport=Mock(return_value={'returncode': 0, 'output': ''}), directory=tmp_path)
    else:
        module.register(host)
    args={'context':{}}
    if fixture['tool'] in {'wechat_send_text', 'wechat_send_file', 'wechat_reply'}:
        args['recipient'] = 'wechat:fixture'
        args.update({'path': '/tmp/fixture.pdf'} if fixture['tool'] == 'wechat_send_file' else {'text': 'fixture'})
        args['idempotency_key'] = 'original'
    args.update(fixture.get('args', {}))
    body=host.tools[fixture['tool']][0](**args)
    assert body['status']['state']==fixture['state']
    jsonschema.validate(body,SCHEMA)


@pytest.mark.parametrize('package', ['messaging', 'wechat-mac'])
def test_fake_stdio_wire_is_receipt_v1_in_one_text_and_structured_content(package, tmp_path):
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    async def run():
        params = StdioServerParameters(command=sys.executable, args=['-m', 'capability.hosts.python',
            f'capability.packages.{package}.fake.server'], env={**os.environ, 'HERMES_HOME': str(tmp_path),
                'PYTHONPATH': os.pathsep.join([str(ROOT), os.environ.get('PYTHONPATH', '')])})
        async with stdio_client(params) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                tools = await session.list_tools()
                assert all(tool.output_schema == SCHEMA for tool in tools.tools)
                if package == 'messaging':
                    body = await session.call_tool('send_message', {'action': 'send', 'target': 'email:fixture@example.com',
                        'message': 'fixture', 'idempotency_key': 'frozen', 'owner_requested': True})
                    assert body.structured_content['status']['state'] == 'succeeded'
                else:
                    body = await session.call_tool('wechat_send_text', {'text': 'fixture', 'recipient': 'wechat:id:fixture',
                        'context': {}, 'idempotency_key': 'frozen', 'owner_requested': True})
                    assert body.structured_content['status']['state'] == 'unknown'
                    read=await session.call_tool('wechat_read_recent',{'context':{}})
                    assert read.structured_content['status']['state']=='succeeded'
                    assert 'content_exposed' in read.structured_content['content'][0]['text']
                    assert len(read.content)==1
                assert len(body.content) == 1 and body.content[0].type == 'text'
                jsonschema.validate(body.structured_content, SCHEMA)
    asyncio.run(run())


@pytest.mark.parametrize('content', [
    {'command': 'printf synthetic_recipient_B'}, {'text': 'fixture', 'path': '/tmp/fixture.pdf'},
    {'text': 'fixture', 'operation': 'message.file'}, {'path': '/tmp/fixture.pdf'},
])
def test_wechat_text_tool_cannot_smuggle_code_or_a_different_operation(content, tmp_path):
    server = importlib.import_module('capability.packages.wechat-mac.server.server')
    transport = Mock();host = Host();server.register(host, transport=transport, directory=tmp_path)
    send, tool = host.tools['wechat_send_text']
    assert set(tool.input_schema['required']) == {'text', 'recipient', 'context'}
    assert 'command' not in tool.input_schema['properties'] and tool.input_schema['additionalProperties'] is False
    body = send(recipient='wechat:id:fixture_a', context={}, idempotency_key='original', **content)
    assert body['status']['state'] == 'failed' and not body['effects']
    transport.assert_not_called()


@pytest.mark.parametrize('tool,content', [('wechat_send_text', {'text': 'fixture'}),
                                        ('wechat_send_file', {'path': '/tmp/fixture.pdf'})])
def test_real_wechat_sender_records_title_mismatch_without_retry(tool, content, tmp_path):
    server = importlib.import_module('capability.packages.wechat-mac.server.server')
    transport = Mock(return_value={'not_executed': 'WECHAT_CHAT_TITLE_MISMATCH'})
    host = Host();server.register(host, transport=transport, directory=tmp_path)
    send = host.tools[tool][0]
    args = {'recipient': '测试联系人', 'context': {}, 'idempotency_key': 'original', **content}
    body = send(**args)
    assert (body['status']['state'], body['status']['reason_code']) == ('failed', 'WECHAT_CHAT_TITLE_MISMATCH')
    assert not body['effects'] and body['next']['retry'] == 'forbidden'
    assert send(**args) == body
    changed = {'path': '/tmp/other.pdf'} if tool == 'wechat_send_file' else {'text': 'changed'}
    assert send(**{**args, **changed})['status']['reason_code'] == 'IDEMPOTENCY_CONFLICT'
    transport.assert_called_once()


def test_adapters_stay_below_200_lines():
    paths = list((PACKAGES / 'messaging/server').glob('*.py')) + list((PACKAGES / 'wechat-mac/server').glob('*.py'))
    paths += [ROOT / 'capability/hosts/python.py', ROOT / 'integrations/hermes/personal_aios/packaged_messaging.py']
    assert all(len(path.read_text().splitlines()) <= 200 for path in paths)
    assert len((ROOT / 'capability/sdk/python/streamable_http.py').read_text().splitlines()) <= 150


def test_shared_host_env_and_secret_file_fallback_without_wechat(tmp_path, monkeypatch):
    from capability.packages.load import load_packages
    from capability.packages.messaging.server import server as msg_server
    product = {'capability_packages': {'enabled': ['meeting-assistant', 'messaging'],
                                       'gateway': ['meeting-assistant', 'messaging']}}
    servers, _, _ = load_packages(ROOT, product, tmp_path, secrets_dir=tmp_path,
                                  environ={'PAIOS_INTEGRATION_PORT': '19661', 'PAIOS_HERMES_PORT': '19660'})
    env = servers['yimi_shared']['env']
    assert env['PAIOS_INTEGRATION_PORT'] == '19661'
    assert env['API_SERVER_PORT'] == '19660'

    secret_file = tmp_path / 'hermes-api.key'
    secret_file.write_text('file-key-1\n')
    captured = {}

    class FakeResp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return b'{"success": true}'

    monkeypatch.setenv('API_SERVER_PORT', '19660')
    monkeypatch.delenv('API_SERVER_KEY', raising=False)
    real_read_text = Path.read_text
    monkeypatch.setattr(Path, 'read_text', lambda self, *a, **kw:
                        real_read_text(secret_file, *a, **kw) if str(self) == '/run/secrets/hermes-api.key'
                        else real_read_text(self, *a, **kw))
    import urllib.request
    monkeypatch.setattr(urllib.request, 'urlopen', lambda req, timeout=None: (
        captured.update(auth=req.headers.get('Authorization'), url=req.full_url, timeout=timeout) or FakeResp()))
    delivery = msg_server.create(directory=tmp_path)
    res = delivery.invoke(idempotency_key='fallback-1', target='email:fixture@example.com', message='hi')
    assert res['status']['state'] == 'succeeded'
    assert captured['auth'] == 'Bearer file-key-1'
    assert captured['url'] == 'http://127.0.0.1:19660/v1/paios/capability/native-message'



@pytest.mark.parametrize('enabled', [
    {'messaging'}, {'messaging', 'wechat-mac'},
    {'messaging', 'wechat-mac', 'phone'}, {'messaging', 'wechat-mac', 'owner-mac'},
    {'messaging', 'wechat-mac', 'phone', 'owner-mac'}])
def test_package_switch_retires_only_migrated_middleware_and_consumes_owner_judgment(monkeypatch, enabled):
    from types import SimpleNamespace
    from integrations.hermes.personal_aios import effects
    from tools import send_message_tool
    sender=Mock(return_value='{"success":true}')
    monkeypatch.setattr(send_message_tool,'send_message_tool',sender)
    tools, hooks, middleware = {}, {}, []
    def add(name, group, schema, function, **kw):
        tools[name]=(schema,function)
        return object()
    effects.register(SimpleNamespace(register_tool=add,register_hook=lambda name,fn:hooks.update({name:fn}),
        register_middleware=lambda *args:middleware.append(args)),SimpleNamespace(capability_enabled=lambda name:name in enabled))
    assert middleware == []
    assert 'paios_effect_check' in tools
    schema, handler=tools['send_message']
    assert 'effect' not in schema['parameters']['properties'] and 'requested' not in schema['parameters']['properties']
    args={'target':'email:fixture@example.com','message':'fixture','owner_requested':True,'idempotency_key':'fixture'}
    pinned=hooks['pre_tool_call']('send_message',args)['args']
    result=json.loads(handler(pinned))
    assert result['structuredContent']['status']['state']=='succeeded'
    assert 'owner_requested' not in sender.call_args.args[0]


def test_two_packages_share_one_host_without_sharing_execution_identifiers(tmp_path):
    host=Host()
    importlib.import_module('capability.packages.messaging.fake.server').register(host)
    importlib.import_module('capability.packages.wechat-mac.fake.server').register(host)
    declared = {name for package in ('messaging', 'wechat-mac') for name in json.loads(
        (PACKAGES / package / 'plugin.json').read_text())['extensions']['ai.yimi.capability']['tools']}
    assert set(host.tools) == declared
    with pytest.raises(ValueError,match='Duplicate'):
        importlib.import_module('capability.packages.messaging.fake.server').register(host)


def test_family_switch_reads_existing_gateway_catalog_projection_and_rolls_back_without_rpc(tmp_path):
    from integrations.hermes.personal_aios import PersonalAIOSProvider
    config=tmp_path/'config.yaml'
    config.write_text(json.dumps({'personal_aios':{'capability_tools':['mcp__messaging__send_message']}}))
    provider=PersonalAIOSProvider()
    assert provider.capability_enabled('messaging') is True
    assert provider.capability_enabled('wechat-mac') is False
    config.write_text(json.dumps({'personal_aios':{'capability_tools':[]}}))
    assert PersonalAIOSProvider().capability_enabled('messaging') is False
