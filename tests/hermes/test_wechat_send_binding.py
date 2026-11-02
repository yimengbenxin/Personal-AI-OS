"""The actual WeChat execution boundary, with no live Mac or fabricated chat identity."""
import importlib
import json
import shlex
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch


class SendBinding(unittest.TestCase):
    def setUp(self):
        self.server = importlib.import_module('capability.packages.wechat-mac.server.server')
        self.owner = types.ModuleType('integrations.hermes.personal_aios.owner_mac')
        self.owner.OwnerMacUnbound = type('OwnerMacUnbound', (RuntimeError,), {})
        self.owner.environment = MagicMock()
        self.owner.environment.return_value.__enter__.return_value.execute.return_value = {
            'returncode': 0, 'output': 'synthetic recorder only'}
        self.owner.resolve = Mock()
        self.context = {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}
        self.modules = patch.dict(sys.modules, {self.owner.__name__: self.owner})
        self.modules.start()
        self.addCleanup(self.modules.stop)

    def refused(self, name, args, reason):
        tools = {}
        host = types.SimpleNamespace(add=lambda name, fn, *unused: tools.update({name: fn}))
        with tempfile.TemporaryDirectory(prefix='wechat-binding-refusal-') as folder:
            self.server.register(host, directory=folder)
            result = tools[name](context=self.context, recipient='wechat:id:fixture_a', idempotency_key='refusal', **args)
        self.assertEqual(result['status'], {'state': 'failed', 'reason_code': reason})
        self.owner.environment.assert_not_called()
        self.owner.resolve.assert_not_called()

    def test_approved_A_cannot_execute_an_independently_supplied_B_command(self):
        self.refused('wechat_send_text', {'text': 'fixture', 'command': 'printf synthetic_recipient_B'},
                     'WECHAT_EXECUTABLE_ARGUMENT_FORBIDDEN')

    def test_approved_text_cannot_execute_an_independently_supplied_file_batch(self):
        self.refused('wechat_send_text', {'text': 'fixture', 'command': 'printf synthetic_file_send'},
                     'WECHAT_EXECUTABLE_ARGUMENT_FORBIDDEN')

    def test_structured_A_text_refuses_without_machine_observed_current_chat_identity(self):
        self.refused('wechat_send_text', {'text': 'literal $(false); 中文'}, 'WECHAT_CHAT_IDENTITY_UNVERIFIED')

    def test_directory_name_is_never_promoted_to_positive_chat_identity(self):
        self.refused('wechat_send_file', {'path': '/tmp/fixture.pdf'}, 'WECHAT_CHAT_IDENTITY_UNVERIFIED')

    def test_text_approval_cannot_select_file_content_at_the_execution_boundary(self):
        self.refused('wechat_send_text', {'path': '/tmp/fixture.pdf'}, 'WECHAT_SEND_CONTENT_INVALID')

    def test_file_send_cannot_create_its_own_approval_identity_after_confirmation(self):
        self.refused('wechat_send_file', {'chat_identity': {'display_name': 'fixture'}, 'path': '/tmp/fixture.pdf'},
                     'WECHAT_ATTACHMENT_IDENTITY_REQUIRED')

    def test_caller_cannot_supply_a_file_identity_to_the_preparation_hook(self):
        with self.assertRaisesRegex(ValueError, 'WECHAT_SEND_CONTENT_INVALID'):
            self.server.prepare_call('wechat_send_file', {
                'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                'file_identity': {'device': 1, 'inode': '23', 'size': 3, 'sha256': 'a' * 64},
            })
        self.owner.environment.assert_not_called()
        self.owner.resolve.assert_not_called()

    def test_execute_passes_only_the_frozen_title_and_literal_text_to_ax_send(self):
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        self.owner.environment.return_value.__enter__.return_value.execute.return_value = {
            'returncode': 0, 'output': json.dumps({'not_executed': 'WECHAT_CHAT_IDENTITY_UNVERIFIED'})}
        identity = {'display_name': 'A', 'unique': True, 'source': 'directory'}
        content = {'text': 'literal $(false); 中文'}
        result = self.server.execute({'context': self.context, 'target': 'wechat:id:fixture_a',
            'operation': 'message.text', 'content': content, 'chat_identity': identity})

        self.assertEqual(result, {'not_executed': 'WECHAT_CHAT_IDENTITY_UNVERIFIED'})
        self.owner.resolve.assert_called_once_with(self.context, '', read_only=False)
        self.owner.environment.assert_called_once_with(self.context, 'fixture_mac', read_only=False)
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        command = execute.call_args.args[0]
        argv = shlex.split(command)
        self.assertEqual(argv[:2], ['printf', '%s'])
        self.assertEqual(argv[3], '|')
        cache_key = (Path(self.server.__file__).parents[4] /
                     'integrations/hermes/personal_aios/errands/wechat/references/cache-key.txt').read_text().strip()
        self.assertEqual(argv[4], f'/synthetic-home/Library/Application Support/PersonalAIOS/wechat/{cache_key}/ax-send')
        self.assertEqual(len(argv), 5)
        self.assertEqual(json.loads(argv[2]), {
            'identity': identity, 'operation': 'message.text', 'content': content,
        })
        self.assertNotIn('fixture_b', command)
        self.assertNotIn('command', json.loads(argv[2]))
        execute.assert_called_once_with(command, timeout=120, bounded_capture=True)

    def test_file_approval_freezes_native_file_identity_and_the_paired_device(self):
        recipients = importlib.import_module('integrations.hermes.personal_aios.send_recipients')
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        identity = {
            'source': {'device': 1, 'inode': '23', 'size': 3, 'sha256': 'a' * 64},
            'snapshot': None,
            'snapshot_path': '/synthetic-owned-snapshot/uuid/uuid-fixture.pdf',
        }
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        execute.return_value = {'returncode': 0, 'output': json.dumps({'file_identity': identity})}
        with patch.object(recipients, 'prepare_wechat_send', return_value={
                'args': {'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                         'chat_identity': {'display_name': 'fixture'}},
                'consent': {},
        }):
            prepared = self.server.prepare_call('wechat_send_file', {
                'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                'preparation_id': 'c' * 64,
            })
        self.assertEqual(prepared['args'].get('file_identity'), identity)
        self.assertEqual(prepared.get('resource'), {'file_identity': identity, 'device_id': 'fixture_mac'})
        self.assertEqual(prepared['args']['device_id'], 'fixture_mac')
        self.assertEqual(prepared['consent']['summary'], '/tmp/fixture.pdf')
        command = shlex.split(execute.call_args.args[0])
        self.assertEqual(command[-1], '--inspect-file')
        self.assertEqual(json.loads(command[2]), {'path': '/tmp/fixture.pdf', 'reserve_only': True,
                                                  'preparation_id': 'c' * 64})
        self.owner.environment.assert_called_once_with(self.context, 'fixture_mac', read_only=True)
        execute.return_value = {'returncode': 0, 'output': json.dumps({'not_executed': 'WECHAT_ATTACHMENT_CHANGED'})}
        tools = {}
        host = types.SimpleNamespace(add=lambda name, fn, *args: tools.update({name: fn}))
        with tempfile.TemporaryDirectory(prefix='wechat-file-binding-') as folder:
            self.server.register(host, directory=folder)
            send = tools['wechat_send_file']
            result = send(**prepared['args'], idempotency_key='frozen-file')
            self.assertEqual(result['status']['reason_code'], 'WECHAT_ATTACHMENT_CHANGED')
            self.assertEqual(result['status']['state'], 'failed')
            self.assertEqual(send(**prepared['args'], idempotency_key='frozen-file'), result)
        self.assertEqual(execute.call_count, 2, 'one inspection and one send; replay never inspects or sends again')
        payload = json.loads(shlex.split(execute.call_args.args[0])[2])
        self.assertEqual(payload['content'], {'path': '/tmp/fixture.pdf', 'file_identity': identity})
        self.owner.environment.assert_called_with(self.context, 'fixture_mac', read_only=False)

    def test_file_input_gets_one_existing_after_check_and_never_a_sent_guess(self):
        calls = []
        observation = {'ok': True, 'content_exposed': True, 'windows': [
            {'content_exposed': True, 'title': '测试联系人', 'messages': ['same visible text']} ]}

        def transport(args):
            calls.append(args)
            if args.get('read_recent') is True:
                return {'returncode': 0, 'output': json.dumps(observation, ensure_ascii=False)}
            return {'input_posted': True, 'detail': 'verified_attachment_preview'}

        tools = {}
        host = types.SimpleNamespace(add=lambda name, fn, *unused: tools.update({name: fn}))
        identity = {'source': {'device': 1, 'inode': '23', 'size': 3, 'sha256': 'a' * 64},
                    'snapshot': None,
                    'snapshot_path': '/synthetic-owned-snapshot/uuid/uuid-fixture.pdf'}
        with tempfile.TemporaryDirectory(prefix='wechat-after-check-') as folder:
            self.server.register(host, transport=transport, directory=folder)
            result = tools['wechat_send_file'](recipient='wechat:id:fixture_a', context=self.context,
                idempotency_key='file-after-check', device_id='fixture_mac', chat_identity={
                    'display_name': '测试联系人', 'unique': False, 'source': 'fixture'},
                file_identity=identity, path='/tmp/fixture.pdf')

        self.assertEqual(len(calls), 2, calls)
        self.assertIsNone(calls[0].get('read_recent'))
        self.assertIs(calls[1].get('read_recent'), True)
        self.assertEqual(calls[1].get('target'), 'wechat:id:fixture_a')
        self.assertIsNone(calls[1].get('check_for'))  # Check identity is enforced in the shared read result.
        self.assertEqual(result['status']['state'], 'unknown')
        self.assertEqual(result['next']['retry'], 'after_check')
        self.assertEqual(result['next']['check_with'], 'wechat_read_recent')
        self.assertTrue(any(row.get('key') == 'input_posted' and row.get('value') is True
                            for row in result['values']))
        self.assertTrue(any(row.get('key') == 'visible_chat' and 'same visible text' in row.get('text', '')
                            for row in result['content']))
        self.assertFalse(any(effect.get('state') in {'succeeded', 'service_ack', 'verified'}
                             for effect in result['effects']))

    def test_snapshot_finalization_releases_only_certain_non_delivery(self):
        identity = {'source': {'inode': '23'}, 'snapshot': None, 'snapshot_path': '/synthetic-owned-snapshot/uuid/uuid-f.pdf'}
        resource = {'file_identity': identity, 'device_id': 'fixture_mac'}
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        execute.return_value = {'returncode': 0, 'output': json.dumps({'released': True})}
        args = {'context': self.context}
        self.assertEqual(self.server.finalize_call('wechat_send_file', args, resource,
                                                  {'status': {'state': 'unknown'}, 'values': []}), {'retained': True})
        self.assertEqual(self.server.finalize_call('wechat_send_file', args, resource,
                                                  {'status': {'state': 'succeeded'}, 'values': []}), {'retained': True})
        execute.assert_not_called()  # A send acknowledgement alone does not prove the file was read.
        self.assertEqual(self.server.finalize_call('wechat_send_file', args, resource,
                                                  {'status': {'state': 'failed'}}), {'released': True})
        command = shlex.split(execute.call_args.args[0])
        self.assertEqual(command[-1], '--release-file')
        self.assertEqual(json.loads(command[2]), {'file_identity': identity})
        self.owner.resolve.assert_called_with(self.context, 'fixture_mac', read_only=False)

    def test_unexecuted_outcomes_never_contact_the_mac_and_release_failure_never_blocks_the_receipt(self):
        identity = {'source': {'inode': '23'}, 'snapshot': None, 'snapshot_path': '/synthetic-owned-snapshot/uuid/uuid-f.pdf'}
        resource = {'file_identity': identity, 'device_id': 'fixture_mac'}
        args = {'context': self.context}
        for reason in ('confirmation_denied', 'confirmation_expired', 'confirmation_cancelled', 'preparation_abandoned'):
            with self.subTest(reason=reason):
                self.assertEqual(self.server.finalize_call('wechat_send_file', args, resource, {
                    'status': {'state': 'cancelled', 'reason_code': reason}, 'values': []}), {'released': 'not_materialized'})
        self.owner.resolve.assert_not_called()
        self.owner.environment.assert_not_called()
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        for raw in ({'returncode': 0, 'output': json.dumps({'not_executed': 'WECHAT_ATTACHMENT_STORE_BUSY'})},
                    {'returncode': 255, 'output': ''}):
            with self.subTest(raw=raw):
                execute.return_value = raw
                kept = self.server.finalize_call('wechat_send_file', args, resource, {'status': {'state': 'failed'}, 'values': []})
                self.assertEqual(kept['retained'], True, kept)
        self.owner.resolve.side_effect = self.owner.OwnerMacUnbound('OWNER_MAC_UNBOUND')
        self.owner.resolve.side_effect.code = 'OWNER_MAC_UNBOUND'
        kept = self.server.finalize_call('wechat_send_file', args, resource, {'status': {'state': 'failed'}, 'values': []})
        self.assertEqual(kept, {'retained': True, 'release_refused': 'OWNER_MAC_UNBOUND'})

    def test_preparation_inspection_failure_is_a_certain_failure_not_an_unknown_send(self):
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        recipients = importlib.import_module('integrations.hermes.personal_aios.send_recipients')
        for raw, reason in [({'returncode': 127, 'output': ''}, 'WECHAT_PRIMITIVE_MISSING'),
                            ({'returncode': 126, 'output': ''}, 'WECHAT_PRIMITIVE_MISSING'),
                            ({'returncode': 255, 'output': ''}, 'WECHAT_ATTACHMENT_INSPECTION_FAILED'),
                            ({'returncode': 124, 'output': '', 'hermes_timed_out': True}, 'WECHAT_ATTACHMENT_INSPECTION_FAILED')]:
            with self.subTest(returncode=raw['returncode']):
                execute.return_value = raw
                with patch.object(recipients, 'prepare_wechat_send', return_value={
                        'args': {'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context},
                        'consent': {}}):
                    prepared = self.server.prepare_call('wechat_send_file', {
                        'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                        'preparation_id': 'c' * 64})
                self.assertEqual(prepared['receipt']['status'], {'state': 'failed', 'reason_code': reason})
                self.assertEqual(prepared['receipt']['next']['retry'], 'forbidden')

    def release_tools(self, responses):
        tools, schemas, calls = {}, {}, []
        def add(name, fn, schema, *unused):
            tools[name], schemas[name] = fn, schema
        def transport(request):
            calls.append(request)
            return responses.pop(0)
        folder = tempfile.TemporaryDirectory(prefix='wechat-release-')
        self.addCleanup(folder.cleanup)
        self.server.register(types.SimpleNamespace(add=add), transport=transport, directory=folder.name)
        return tools, schemas, calls

    def original(self, confirmation_id, snapshot, key='original-send'):
        identity = {'source': {'inode': '23'}, 'snapshot': None, 'snapshot_path': f'/synthetic-owned-snapshot/{snapshot}/f.pdf'}
        return {'confirmation_id': confirmation_id, 'tool_name': 'mcp__wechat-mac__wechat_send_file',
                'args': {'file_identity': identity, 'device_id': 'original_mac', 'path': '/tmp/original.pdf',
                         'idempotency_key': key, 'recipient': 'wechat:id:fixture_a',
                         'chat_identity': {'display_name': '测试联系人'}, 'context': {'run_id': 'old-run'}}}

    def test_owner_release_uses_the_original_frozen_identity_and_current_owner_context(self):
        tools, schemas, calls = self.release_tools([{'released': True}, {'released': True}])
        originals = [self.original('first', 'a' * 64), self.original('second', 'b' * 64)]
        self.assertNotIn('original_calls', schemas['wechat_release_attachment']['properties'])
        result = tools['wechat_release_attachment'](confirmation_ids=['first', 'second'], outcome='read_complete',
            context=self.context, idempotency_key='release-call', owner_requested=True, original_calls=originals)
        self.assertEqual(result['status']['state'], 'succeeded')
        self.assertEqual(calls, [{'release_file': True, 'context': self.context, 'device_id': 'original_mac',
                                  'file_identity': original['args']['file_identity']} for original in originals])
        self.assertEqual([row['target'] for row in result['effects']], ['first', 'second'])
        self.assertFalse(any(row['kind'] == 'send' for row in result['effects']))
        refused = tools['wechat_release_attachment'](confirmation_ids=['first'], outcome='discarded',
            context=self.context, original_calls=[originals[1]])
        self.assertEqual(refused['status'], {'state': 'failed', 'reason_code': 'WECHAT_ATTACHMENT_ORIGINAL_REQUIRED'})

    def test_settled_release_needs_the_mac_to_see_the_file_settled_in_the_approved_chat(self):
        observation = json.dumps({'ok': True, 'content_exposed': True, 'windows': [{'content_exposed': True}]})
        read = {'returncode': 0, 'output': observation}
        tools, schemas, calls = self.release_tools([
            {'input_posted': True, 'detail': 'verified_attachment_preview', 'named_rows_before': 2}, read,
            {'input_posted': True, 'detail': 'input_unexposed_n15_floor'}, read,
            {'not_executed': 'WECHAT_ATTACHMENT_NOT_SETTLED'}, {'released': True}])
        self.assertNotIn('original_call', schemas['wechat_release_settled_attachment']['properties'])
        original, floor = self.original('sent', 'a' * 64, 'sent-key'), self.original('floor', 'b' * 64, 'floor-key')
        for call in (original, floor):
            sent = tools['wechat_send_file'](**{key: call['args'][key] for key in (
                'recipient', 'path', 'device_id', 'file_identity', 'chat_identity', 'idempotency_key')}, context=self.context)
            self.assertEqual(sent['status']['state'], 'unknown')
        made = len(calls)
        unverifiable = tools['wechat_release_settled_attachment'](confirmation_id='floor', outcome='settled_in_chat',
            context=self.context, original_call=floor)
        self.assertEqual(unverifiable['status'], {'state': 'failed', 'reason_code': 'WECHAT_ATTACHMENT_SETTLE_UNVERIFIABLE'})
        self.assertEqual(len(calls), made, 'the floor shape never asks the Mac to auto-release')
        uploading = tools['wechat_release_settled_attachment'](confirmation_id='sent', outcome='settled_in_chat',
            context=self.context, original_call=original)
        self.assertEqual(uploading['status'], {'state': 'failed', 'reason_code': 'WECHAT_ATTACHMENT_NOT_SETTLED'})
        settled = tools['wechat_release_settled_attachment'](confirmation_id='sent', outcome='settled_in_chat',
            context=self.context, original_call=original)
        self.assertEqual(calls[-1], {'release_file': True, 'context': self.context, 'device_id': 'original_mac',
            'file_identity': original['args']['file_identity'], 'settled_in': '测试联系人', 'named_rows_before': 2})
        self.assertEqual(settled['status']['state'], 'succeeded')
        self.assertEqual([(row['kind'], row['target']) for row in settled['effects']], [('workspace', 'sent')])
        self.assertIn('not delivery evidence', settled['effects'][0]['evidence'])

    def test_full_quota_refuses_at_preparation_with_the_holding_preparation_ids(self):
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        held = [f'{index:064x}' for index in range(8)]
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        execute.return_value = {'returncode': 0, 'output': json.dumps({
            'not_executed': 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT', 'occupied_preparation_ids': held})}
        recipients = importlib.import_module('integrations.hermes.personal_aios.send_recipients')
        with patch.object(recipients, 'prepare_wechat_send', return_value={
                'args': {'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context},
                'consent': {}}):
            prepared = self.server.prepare_call('wechat_send_file', {
                'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                'preparation_id': 'c' * 64})
        refusal = prepared['receipt']
        self.assertEqual(refusal['status'], {'state': 'failed', 'reason_code': 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT'})
        self.assertEqual([row['value'] for row in refusal['values'] if row['key'] == 'occupied_preparation_id'], held)
        self.assertNotIn('resource', prepared, 'nothing is held for the owner to approve')


if __name__ == '__main__':
    unittest.main(verbosity=2)
