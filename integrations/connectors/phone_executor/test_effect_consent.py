"""Native hook send-consent revocation transport; no real account, device, server or approval."""
import io
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from integrations.hermes import yimi_call_context
from integrations.hermes.personal_aios import effects


class EffectConsent(unittest.TestCase):
    def setUp(self):
        public_ids = {'session_id': 'session-owner', 'task_id': 'task-owner',
                      'turn_id': 'turn-owner', 'tool_call_id': 'tool-owner',
                      'api_request_id': 'request-owner'}
        current_call = patch.object(yimi_call_context, 'current_call', return_value=public_ids)
        current_call.start()
        self.addCleanup(current_call.stop)
        self.provider = SimpleNamespace(_gateway_request=Mock(return_value={'context': {'run_id': 'bound-run'}}),
                                        _request=Mock())

    def invoke(self, args):
        return effects.revoke_effect(self.provider, args)

    def test_missing_fields_or_invalid_action_never_call_authority(self):
        for bad in ({}, {'recipient': 'wechat:li'}, {'task_type': 'message.text'},
                    {'action': 'check', 'recipient': 'wechat:li', 'task_type': 'message.text'}):
            with self.subTest(args=bad):
                self.assertEqual(self.invoke(bad)['action'], 'block')
        self.provider._request.assert_not_called()

    def test_revoke_fills_send_effect_and_returns_scope(self):
        self.provider._request.return_value = {'status': 'revoked', 'recipient': 'wechat:name:li', 'task_type': 'message.text'}
        self.assertEqual(self.invoke({'recipient': 'wechat:li', 'task_type': 'message.text'}),
                         {'revoked': True, 'recipient': 'wechat:name:li', 'task_type': 'message.text'})
        self.provider._request.assert_called_once_with('/internal/hermes/effect-consent', {
            'context': {'run_id': 'bound-run'}, 'action': 'revoke',
            'effect': {'kind': 'send', 'recipient': 'wechat:li', 'task_type': 'message.text', 'requested': True}})

    def test_http_and_connection_errors_fail_closed(self):
        for error, prefix in (
            (HTTPError('http://127.0.0.1', 403, 'forbidden', {}, io.BytesIO(b'{"error_code":"OWNER_REQUEST_REQUIRED"}')),
             'OWNER_REQUEST_REQUIRED'),
            (ConnectionError('offline'), 'EFFECT_CONSENT_UNAVAILABLE'),
        ):
            with self.subTest(prefix=prefix):
                self.provider._request.side_effect = error
                result = self.invoke({'recipient': 'wechat:li', 'task_type': 'message.text'})
                self.assertEqual(result['action'], 'block')
                self.assertTrue(result['message'].startswith(prefix))


if __name__ == '__main__':
    unittest.main()
