"""Operation-bound read proofs, using only the production adapters and offline transports."""
import importlib
import importlib.util
import json
from pathlib import Path
from unittest.mock import Mock

import jsonschema
import pytest

from capability.hosts.python import Host

ROOT = Path(__file__).parents[2]
SCHEMA = json.loads((ROOT / 'capability/contracts/receipt.v1.schema.json').read_text())
spec = importlib.util.spec_from_file_location('reconciliation_mijia_fake', ROOT / 'capability/packages/mijia/fake/server.py')
fake = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fake)
from mijia import create_server


@pytest.mark.parametrize('observation,state', [
    ({'ok': True, 'content_exposed': True, 'windows': [
        {'content_exposed': True, 'chat_titles': ['other'], 'recent_visible_messages': ['fixture']}]}, 'succeeded'),
    ({'ok': True, 'content_exposed': True, 'windows': [
        {'content_exposed': True, 'chat_titles': ['fixture'], 'recent_visible_messages': []}]}, 'succeeded'),
    ({'ok': True, 'content_exposed': True, 'windows': [
        {'content_exposed': True, 'chat_titles': ['fixture']},
        {'content_exposed': True, 'chat_titles': ['other']}]}, 'succeeded'),
    ({'ok': True, 'content_exposed': False, 'windows': []}, 'unknown'),
    ({'ok': True, 'content_exposed': True, 'windows': []}, 'unknown'),
    ({'ok': False, 'content_exposed': True, 'windows': []}, 'unknown'),
    ({'content_exposed': True, 'messages': []}, 'unknown'),
    ([], 'unknown'), ('malformed-success', 'unknown'),
], ids=['wrong-chat', 'matching-display-name', 'multiple-chats', 'empty',
        'inconsistent-exposure', 'primitive-error', 'missing-windows', 'wrong-shape', 'malformed-json'])
def test_wechat_read_does_not_prove_message_delivery(observation, state, tmp_path):
    module = importlib.import_module('capability.packages.wechat-mac.server.server')
    output = observation if isinstance(observation, str) else json.dumps(observation)
    transport = Mock(return_value={'returncode': 0, 'output': output})
    host = Host();module.register(host, transport=transport, directory=tmp_path)
    send, _ = host.tools['wechat_send_text']
    read, tool = host.tools['wechat_read_recent']
    assert tool.input_schema['additionalProperties'] is False
    assert 'check_for' in tool.input_schema['properties']
    args = {'text': 'fixture', 'recipient': 'wechat:fixture', 'context': {}, 'idempotency_key': 'original'}
    original = send(**args)
    assert original['effects'][0]['ref'] == 'original'
    assert original['effects'][0]['verification'] == 'unknown'
    proof = read(context={}, check_for='original')
    jsonschema.validate(proof, SCHEMA)
    assert proof['status']['state'] == state
    assert not proof['effects']
    if state == 'unknown':
        assert proof['next']['retry'] == 'after_check'
    assert transport.call_args.args[0] == {'read_recent': True, 'context': {}, 'device_id': ''}
    assert send(**args) == original
    assert transport.call_count == 2, 'same-call replay must not execute another send'


def test_wechat_observation_without_reconciliation_and_transport_failures(tmp_path):
    module = importlib.import_module('capability.packages.wechat-mac.server.server')
    observed = {'ok': True, 'content_exposed': True, 'windows': [
        {'content_exposed': True, 'chat_titles': ['fixture'], 'recent_visible_messages': ['visible text']}]}
    transport = Mock(return_value={'returncode': 0, 'output': json.dumps(observed)})
    host = Host();module.register(host, transport=transport, directory=tmp_path)
    read, _ = host.tools['wechat_read_recent']
    unbound = read(context={})
    assert unbound['status']['state'] == 'succeeded'
    assert not unbound['effects']
    assert json.loads(unbound['content'][0]['text']) == observed
    transport.return_value = {**observed, 'chat_title': 'wechat:fixture'}
    bound = read(recipient='wechat:fixture', context={}, check_for='original')
    assert bound['status']['state'] == 'succeeded' and not bound['effects']
    transport.return_value = {'returncode': 1, 'output': ''}
    assert not read(recipient='wechat:fixture', context={}, check_for='original')['effects']


def test_wechat_read_outcomes_are_typed_where_they_arise_and_defects_are_not_transport_failures(tmp_path):
    """RQ-142: a missing deployment value, a platform refusal and a primitive failure were all reported as
    TRANSPORT_DISCONNECTED; only a dropped SSH session may say so."""
    from integrations.hermes.personal_aios.owner_mac import OwnerMacUnbound
    from tools.environments.base import EnvironmentConnectionError
    module = importlib.import_module('capability.packages.wechat-mac.server.server')
    transport = Mock()
    host = Host();module.register(host, transport=transport, directory=tmp_path)
    read, _ = host.tools['wechat_read_recent']
    def outcome(**result):
        transport.side_effect, transport.return_value = None, result
        body = read(recipient='wechat:fixture', context={}, check_for='original')
        jsonschema.validate(body, SCHEMA)
        assert not body['effects']
        return body['status']['state'], body['status']['reason_code']
    assert outcome(returncode=255, output='') == ('unknown', 'TRANSPORT_DISCONNECTED')
    assert outcome(returncode=124, output='', hermes_timed_out=True) == ('unknown', 'WECHAT_READ_TIMEOUT')
    assert outcome(returncode=127, output='') == ('failed', 'WECHAT_PRIMITIVE_MISSING')
    failure = json.dumps({'ok': False, 'error': 'WeChat is not frontmost; no input posted'})
    assert outcome(returncode=1, output=failure) == ('failed', 'WECHAT_READ_FAILED')
    assert read(context={})['content'] == [
        {'key': 'primitive_error', 'text': 'WeChat is not frontmost; no input posted', 'provenance': 'observed'}]
    for raised, expected in [(OwnerMacUnbound('OWNER_MAC_UNAVAILABLE'), ('failed', 'OWNER_MAC_UNAVAILABLE')),
                             (EnvironmentConnectionError('ssh refused'), ('failed', 'OWNER_MAC_UNREACHABLE'))]:
        transport.side_effect = raised
        body = read(recipient='wechat:fixture', context={})
        assert (body['status']['state'], body['status']['reason_code']) == expected
    # The production failure: the shared host lacked PAIOS_INTEGRATION_PORT and the KeyError read as a disconnect.
    for defect in (KeyError('PAIOS_INTEGRATION_PORT'), TimeoutError('fixture')):
        transport.side_effect = defect
        with pytest.raises(type(defect)):
            read(recipient='wechat:fixture', context={})


@pytest.mark.asyncio
@pytest.mark.parametrize('scene', [False, True])
async def test_mijia_unknown_execution_and_read_proofs_use_device_identity(tmp_path, monkeypatch, scene):
    def forbidden(*args, **kwargs):
        pytest.fail('reconciliation fixtures must never contact Xiaomi')
    monkeypatch.setattr('requests.sessions.Session.request', forbidden)
    api = fake.FakeAPI();server = create_server(api, fake.load_spec, tmp_path)
    await server.call_tool('refresh_devices', {})
    tools = {tool.name: tool for tool in await server.list_tools()}
    assert 'check_for' in tools['read_device'].input_schema['properties']
    assert tools['read_device'].input_schema.get('additionalProperties') is False
    step = {'device': '客厅灯', 'service': 'light', 'property': 'on', 'value': True}
    if scene:
        api.outcome = 'succeeded';set_property = api.set_devices_prop
        def first_then_unknown(params):
            result = set_property(params)
            api.outcome = 'unknown'
            return result
        monkeypatch.setattr(api, 'set_devices_prop', first_then_unknown)
        args = {'name': 'fixture', 'steps': [step, {**step, 'device': '空调', 'service': 'air-conditioner'}], 'idempotency_key': 'original'}
    else:
        api.outcome = 'unknown';args = {**step, 'idempotency_key': 'original'}
    original = (await server.call_tool('run_scene' if scene else 'control_device', args)).structured_content
    jsonschema.validate(original, SCHEMA)
    assert original['status']['state'] == ('partial' if scene else 'unknown')
    assert original['next']['retry'] == 'after_check'
    assert {effect['ref'] for effect in original['effects']} == {'original'}
    assert {effect['target'] for effect in original['effects']} == ({'mijia:0', 'mijia:2'} if scene else {'mijia:0'})
    assert [effect['verification'] for effect in original['effects']] == (['service_ack', 'unknown'] if scene else ['unknown'])
    for device, target in [('客厅灯', 'mijia:0'), ('空调', 'mijia:2')]:
        proof = (await server.call_tool('read_device', {'device': device, 'check_for': 'original'})).structured_content
        jsonschema.validate(proof, SCHEMA)
        assert proof['status']['state'] == 'succeeded'
        assert proof['effects'][0]['target'] == target
        assert proof['effects'][0]['ref'] == 'original'
    assert api.writes == (2 if scene else 1), 'checks must not execute the original operation'
