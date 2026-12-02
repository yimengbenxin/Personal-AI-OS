"""The explicit checker returns platform decisions without waiting for a native callback."""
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
        return {'status': 'send_via_capability'}

    state.provider = SimpleNamespace(_request=Mock(side_effect=request),
        _gateway_request=lambda operation, body: {'context': {
            'run_id': state.run, 'session_id': body['session_id'], 'tool_call_id': body['tool_call_id']}})
    def register_tool(name, toolset, schema, handler, **kwargs):
        state.tools[name] = (schema, handler)
        return object()
    effects.register(SimpleNamespace(register_tool=register_tool), state.provider)
    state.explicit = lambda effect, session='session-one', call='call-one': json.loads(native_runtime.execute(
        'paios_effect_check', {'effect': effect}, lambda args: state.tools['paios_effect_check'][1](args),
        session_id=session, tool_call_id=call))
    return state


def test_explicit_send_check_directs_the_model_to_the_real_send(gate):
    effect = {'kind': 'send', 'recipient': 'email:fixture@example.com', 'task_type': 'message.text', 'requested': True}
    assert gate.explicit(effect) == {'allowed': False, 'reason': '请直接调用发送能力包，首次发送时平台会确认。'}
    assert len(gate.calls) == 1 and not gate.prompts
    assert 'approved' not in gate.calls[0]


def test_legacy_direct_sender_is_retired(gate):
    result = json.loads(gate.tools['send_message'][1]({'target': 'email:fixture@example.com', 'message': 'fixture'}))
    assert '能力包' in result['error']
    assert not gate.calls


def test_revoked_checks_block_execution_and_explicit_revocation_reports_the_scope(gate, native_runtime):
    effect = {'kind': 'send', 'recipient': 'wechat:测试联系人', 'task_type': 'message.text', 'requested': True}
    gate.provider._request.side_effect = None
    gate.provider._request.return_value = {'status': 'revoked', 'recipient': effect['recipient'], 'task_type': effect['task_type']}
    assert gate.explicit(effect) == {'allowed': False, 'reason': '授权已撤销'}
    args = {'action': 'revoke', 'effect': effect}
    result = json.loads(native_runtime.execute('paios_effect_check', args, lambda value: gate.tools['paios_effect_check'][1](value),
                                               session_id='session-one', tool_call_id='revoke'))
    assert result == {'revoked': True, 'recipient': effect['recipient'], 'task_type': effect['task_type']}
    assert gate.provider._request.call_args.args[1]['action'] == 'revoke'
    gate.provider._request.return_value = {'status': 'send_kind_required'}
    assert gate.explicit(effect) == {'allowed': False, 'reason': '请按实际发送内容使用 message.text 或 message.file 重新检查'}


@pytest.mark.parametrize('error', [ConnectionError('synthetic'), HTTPError('http://127.0.0.1', 403, 'synthetic', {},
    BytesIO(b'{"error_code":"OWNER_REQUEST_REQUIRED"}'))])
def test_unavailable_or_unauthorized_authority_never_allows(gate, error):
    gate.provider._request.side_effect = error
    result = gate.explicit({'kind': 'send', 'recipient': 'email:fixture@example.com', 'task_type': 'message.text', 'requested': True})
    assert result['allowed'] is False
    assert result['reason'].startswith(('EFFECT_CONSENT_UNAVAILABLE', 'OWNER_REQUEST_REQUIRED'))
