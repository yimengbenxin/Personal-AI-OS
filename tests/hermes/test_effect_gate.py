"""The explicit effect tool is revoke-only and delegates durable state to the platform."""
import json
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.error import HTTPError

import pytest

from integrations.hermes.personal_aios import effects
from test_provider_context import native_runtime


@pytest.fixture
def gate(monkeypatch, native_runtime):
    from gateway import session_context
    state = SimpleNamespace(run='run-one', owner=True, records={}, calls=[], tools={}, prompts=[], denied=set())
    monkeypatch.setattr(session_context, 'get_api_run_id', lambda _: state.run)

    def request(path, body):
        assert path == '/internal/hermes/effect-consent'
        state.calls.append(body)
        if not state.owner:
            raise PermissionError('OWNER_REQUEST_REQUIRED')
        assert body.get('action') == 'revoke'
        return {'status': 'revoked', 'recipient': body['effect']['recipient'], 'task_type': body['effect']['task_type']}

    state.provider = SimpleNamespace(_request=Mock(side_effect=request),
        _gateway_request=lambda operation, body: {'context': {
            'run_id': state.run, 'session_id': body['session_id'], 'tool_call_id': body['tool_call_id']}})
    def register_tool(name, toolset, schema, handler, **kwargs):
        state.tools[name] = (schema, handler)
        return object()
    effects.register(SimpleNamespace(register_tool=register_tool), state.provider)
    state.explicit = lambda args, session='session-one', call='call-one': json.loads(native_runtime.execute(
        'paios_effect_check', args, lambda value: state.tools['paios_effect_check'][1](value),
        session_id=session, tool_call_id=call))
    return state


def test_explicit_tool_schema_is_revoke_only_and_sends_revoke_action(gate):
    schema, _ = gate.tools['paios_effect_check']
    assert schema['parameters']['required'] == ['recipient', 'task_type']
    assert 'effect' not in schema['parameters']['properties']
    assert schema['parameters']['properties']['action'] == {'type': 'string', 'enum': ['revoke']}
    result = gate.explicit({'recipient': 'wechat:测试联系人', 'task_type': 'message.text'})
    assert result == {'revoked': True, 'recipient': 'wechat:测试联系人', 'task_type': 'message.text'}
    assert len(gate.calls) == 1 and not gate.prompts
    assert gate.calls[0]['action'] == 'revoke'
    assert gate.calls[0]['effect'] == {'kind': 'send', 'recipient': 'wechat:测试联系人',
                                       'task_type': 'message.text', 'requested': True}
    assert 'approved' not in gate.calls[0]


def test_legacy_direct_sender_is_retired(gate):
    result = json.loads(gate.tools['send_message'][1]({'target': 'email:fixture@example.com', 'message': 'fixture'}))
    assert '能力包' in result['error']
    assert not gate.calls


def test_invalid_action_or_missing_scope_is_blocked_without_calling_server(gate):
    assert gate.explicit({'action': 'check', 'recipient': 'wechat:测试联系人', 'task_type': 'message.text'}) == {
        'allowed': False, 'reason': 'EFFECT_ACTION_INVALID'}
    assert gate.explicit({'recipient': '', 'task_type': 'message.text'})['allowed'] is False
    assert not gate.calls


@pytest.mark.parametrize('error', [ConnectionError('synthetic'), HTTPError('http://127.0.0.1', 403, 'synthetic', {},
    BytesIO(b'{"error_code":"OWNER_REQUEST_REQUIRED"}'))])
def test_unavailable_or_unauthorized_authority_never_allows(gate, error):
    gate.provider._request.side_effect = error
    result = gate.explicit({'recipient': 'email:fixture@example.com', 'task_type': 'message.text'})
    assert result['allowed'] is False
    assert result['reason'].startswith(('EFFECT_CONSENT_UNAVAILABLE', 'OWNER_REQUEST_REQUIRED'))
