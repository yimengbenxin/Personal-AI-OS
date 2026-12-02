"""Native hook consent transport; no real account, device, server or approval."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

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
        self.effect = {'kind': 'send', 'recipient': 'contact:li', 'task_type': 'wechat_message', 'requested': True}

    def invoke(self, args):
        return effects.check_effect(self.provider, 'phone_task', args, 'session', '')

    def test_missing_classification_cannot_start_phone_task(self):
        self.assertEqual(self.invoke({})['action'], 'block')
        self.provider._request.assert_not_called()

    def test_pending_returns_then_later_call_reuses_platform_approval(self):
        confirmation = {'confirmation_id': 'c' * 64, 'confirmed_by': 'owner',
                        'confirmed_at': '2026-10-22T12:00:00Z',
                        'surface': {'device_id': 'owner-phone', 'device_type': 'phone'}}
        approval = {**confirmation, 'choice': 'once', 'reused': True}
        self.provider._request.side_effect = [
            {'status': 'confirmation_required', 'confirmation_id': confirmation['confirmation_id']},
            {'status': 'allowed', 'approval': approval}]
        self.assertEqual(self.invoke({'effect': self.effect}), {
            'action': 'block', 'status': 'confirmation_required',
            'confirmation_id': confirmation['confirmation_id'], 'message': '待主人确认'})
        self.provider._request.assert_called_once_with('/internal/hermes/effect-consent', {
            'context': {'run_id': 'bound-run'}, 'effect': self.effect, 'ride_ok': False})
        self.assertEqual(self.invoke({'effect': self.effect}), approval)

    def test_only_exact_ride_flag_reaches_bound_authority(self):
        self.provider._request.return_value = {'status': 'allowed'}
        for flag in (True, False, 'true'):
            self.assertIsNone(self.invoke({'effect': {'kind': 'external', 'task_type': 'ride_request', 'requested': True}, 'ride_ok': flag}))
            self.assertIs(self.provider._request.call_args.args[1]['ride_ok'], flag is True)

    def test_denial_and_expiry_remain_blocked(self):
        for status, message in (('rejected', '主人已拒绝'), ('expired', '确认已过期')):
            with self.subTest(status=status):
                self.provider._request.reset_mock()
                self.provider._request.return_value = {'status': status, 'confirmation_id': 'card-id'}
                self.assertEqual(self.invoke({'effect': self.effect}), {
                    'action': 'block', 'status': status, 'confirmation_id': 'card-id', 'message': message})
                self.provider._request.assert_called_once()


if __name__ == '__main__':
    unittest.main()
