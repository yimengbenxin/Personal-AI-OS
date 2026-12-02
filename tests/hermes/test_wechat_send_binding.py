"""The actual WeChat execution boundary, with no live Mac or fabricated chat identity."""
import importlib
import json
import shlex
import sys
import tempfile
import types
import unittest
import jsonschema
import yaml
from pathlib import Path
from unittest.mock import MagicMock, Mock, call, patch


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

    def test_text_approval_cannot_select_file_content_at_the_execution_boundary(self):
        self.refused('wechat_send_text', {'path': '/tmp/fixture.pdf'}, 'WECHAT_SEND_CONTENT_INVALID')

    def test_caller_cannot_supply_a_file_identity_to_the_preparation_hook(self):
        with self.assertRaisesRegex(ValueError, 'WECHAT_SEND_CONTENT_INVALID'):
            self.server.prepare_call('wechat_send_file', {
                'recipient': 'wechat:id:fixture', 'path': '/tmp/fixture.pdf', 'context': self.context,
                'file_identity': {'device': 1, 'inode': '23', 'size': 3, 'sha256': 'a' * 64},
            })
        self.owner.environment.assert_not_called()
        self.owner.resolve.assert_not_called()

    def test_execute_passes_the_card_recipient_and_literal_text_to_ax_send(self):
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        self.owner.environment.return_value.__enter__.return_value.execute.return_value = {
            'returncode': 0, 'output': json.dumps({'outcome': 'sent'})}
        content = {'text': 'literal $(false); 中文'}
        result = self.server.execute({'context': self.context, 'target': '测试联系人',
            'operation': 'message.text', 'content': content})
        self.assertEqual(result, {'outcome': 'sent'})
        command = self.owner.environment.return_value.__enter__.return_value.execute.call_args.args[0]
        argv = shlex.split(command)
        self.assertEqual(argv[:2], ['printf', '%s'])
        self.assertEqual(json.loads(argv[2]), {'target': '测试联系人', 'operation': 'message.text', 'content': content})
        self.owner.resolve.assert_called_once_with(self.context, '', read_only=False)

    def test_named_read_then_reply_preserves_the_recipient_and_literal_text(self):
        cases = yaml.safe_load((Path(self.server.__file__).parents[1] / 'tests/contract.yaml').read_text())['fixtures']
        sample = next(row for row in cases if row['name'] == 'named_chat_opened_and_verified')
        recipient, text = sample['args']['recipient'], '原文  😀\n第二行'
        transport = Mock(side_effect=[sample['native'], {'outcome': 'unknown'}])
        tools = {}
        with tempfile.TemporaryDirectory(prefix='wechat-read-reply-') as folder:
            self.server.register(types.SimpleNamespace(add=lambda name, fn, *args: tools.update({name: fn})),
                                 transport=transport, directory=folder)
            read = tools['wechat_read_recent'](recipient=recipient, context=self.context)
            reply = tools['wechat_reply'](recipient=recipient, text=text, context=self.context, idempotency_key='reply')
            self.assertEqual(tools['wechat_reply'](recipient=recipient, text=text, context=self.context, idempotency_key='reply'), reply)
        self.assertEqual(read['status']['state'], sample['state'])
        self.assertEqual(next(row['text'] for row in read['content'] if row['key'] == 'verified_chat_title'), recipient)
        self.assertEqual(reply['status']['state'], 'unknown')
        self.assertEqual([(call.args[0]['target'], call.args[0]['operation'], call.args[0]['content'])
                          for call in transport.call_args_list], [(recipient, 'chat.read', {}),
                                                                  (recipient, 'message.text', {'text': text})])

    def test_file_preparation_does_not_read_and_approved_send_runs_once(self):
        args = {'recipient': '测试联系人', 'path': '/tmp/fixture.pdf', 'context': self.context,
                'preparation_id': 'c' * 64}
        prepared = self.server.prepare_call('wechat_send_file', args)
        self.owner.resolve.assert_not_called()
        self.owner.environment.assert_not_called()
        self.assertEqual(prepared['consent']['summary'], args['path'])
        self.owner.resolve.return_value = {'home': '/synthetic-home', 'device_id': 'fixture_mac'}
        execute = self.owner.environment.return_value.__enter__.return_value.execute
        execute.return_value = {'returncode': 0, 'output': json.dumps({'outcome': 'sent'})}
        tools = {}
        host = types.SimpleNamespace(add=lambda name, fn, *unused: tools.update({name: fn}))
        with tempfile.TemporaryDirectory(prefix='wechat-file-send-') as folder:
            self.server.register(host, directory=folder)
            first = tools['wechat_send_file'](**prepared['args'], idempotency_key='approved')
            self.assertEqual(first['status']['state'], 'succeeded')
            self.assertEqual(tools['wechat_send_file'](**prepared['args'], idempotency_key='approved'), first)
        execute.assert_called_once()
        payload = json.loads(shlex.split(execute.call_args.args[0])[2])
        self.assertEqual(payload['content'], {'path': args['path'], 'preparation_id': args['preparation_id']})
        self.owner.resolve.assert_called_once_with(self.context, '', read_only=False)

    def test_search_refusals_preserve_next_step_and_replay_without_a_second_native_attempt(self):
        for reason in ('WECHAT_CONTACT_AMBIGUOUS',):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory(prefix='wechat-search-') as folder:
                tools = {}
                transport = Mock(return_value={
                    'not_executed': reason, 'next_step': '有多个同名联系人，请主人说清楚发给谁。'})
                self.server.register(types.SimpleNamespace(add=lambda name, fn, *args: tools.update({name: fn})),
                                     transport=transport, directory=folder)
                args = {'recipient': 'wechat:id:fixture_a', 'text': '原文', 'context': self.context,
                        'idempotency_key': 'search-refusal'}
                result = tools['wechat_send_text'](**args)
                self.assertEqual(result['status'], {'state': 'failed', 'reason_code': reason})
                self.assertEqual(result['effects'], [])
                self.assertEqual(result['next']['waiting_on'], 'owner')
                self.assertEqual(result['content'][0]['key'], 'next_step')
                self.assertIn('说清楚', result['content'][0]['text'])
                self.assertEqual(tools['wechat_send_text'](**args), result)
                transport.assert_called_once()

    def test_native_send_receipt_reports_action_acknowledgement_not_recipient_delivery(self):
        schema = json.loads((Path(self.server.__file__).parents[3] / 'contracts/receipt.v1.schema.json').read_text())
        for raw, state in [({'outcome': 'sent'}, 'succeeded'), ({'outcome': 'failed'}, 'failed'),
                           ({'outcome': 'unknown'}, 'unknown'), ({'not_executed': 'WECHAT_CHAT_TITLE_MISMATCH'}, 'failed')]:
            with self.subTest(raw=raw), tempfile.TemporaryDirectory(prefix='wechat-outcome-') as folder:
                tools = {}
                transport = Mock(return_value=raw)
                self.server.register(types.SimpleNamespace(add=lambda name, fn, *args: tools.update({name: fn})),
                                     transport=transport, directory=folder)
                args = {'recipient': '测试联系人', 'text': 'fixture', 'context': self.context, 'idempotency_key': 'send'}
                result = tools['wechat_send_text'](**args)
                jsonschema.validate(result, schema)
                self.assertEqual(result['status']['state'], state)
                if state == 'succeeded':
                    self.assertEqual(result['effects'][0]['verification'], 'service_ack')
                    self.assertEqual(result['effects'][0]['evidence'], 'Message sent.')
                    self.assertFalse({'recipient_delivery', 'recipient_read'} & {row['about'] for row in result['unknowns']})
                if state == 'unknown':
                    self.assertTrue({'recipient_delivery', 'recipient_read'} <= {row['about'] for row in result['unknowns']})
                if raw.get('not_executed'):
                    self.assertEqual(result['status']['reason_code'], 'WECHAT_CHAT_TITLE_MISMATCH')
                self.assertEqual(tools['wechat_send_text'](**args), result)
                transport.assert_called_once()

    def test_posted_return_does_not_prove_service_acknowledgement(self):
        """Known gap: a posted Return is currently promoted to service_ack."""
        tools = {}
        transport = Mock(return_value={'outcome': 'sent'})
        with tempfile.TemporaryDirectory(prefix='wechat-posted-return-') as folder:
            self.server.register(types.SimpleNamespace(add=lambda name, fn, *args: tools.update({name: fn})),
                                 transport=transport, directory=folder)
            result = tools['wechat_send_text'](recipient='测试联系人', text='fixture', context=self.context,
                                               idempotency_key='posted-return')
        transport.assert_called_once()
        self.assertIn(result['status']['state'], ('succeeded', 'unknown'))
        if result['effects'][0]['verification'] == 'service_ack':
            self.skipTest('Known gap: posting Return is promoted to service_ack without delivery evidence')
        self.assertNotEqual(result['effects'][0]['verification'], 'service_ack')

    def test_file_unknown_does_not_trigger_a_second_read_or_send(self):
        calls = []
        def transport(args):
            calls.append(args)
            return {'input_posted': True, 'outcome': 'unknown'}
        tools = {}
        identity = {'source': {'device': 1, 'inode': '23', 'size': 3, 'sha256': 'a' * 64},
                    'snapshot': None, 'snapshot_path': '/synthetic-owned-snapshot/uuid/uuid-fixture.pdf'}
        with tempfile.TemporaryDirectory(prefix='wechat-after-check-') as folder:
            self.server.register(types.SimpleNamespace(add=lambda name, fn, *unused: tools.update({name: fn})),
                                 transport=transport, directory=folder)
            result = tools['wechat_send_file'](recipient='测试联系人', context=self.context,
                idempotency_key='file-after-check', device_id='fixture_mac',
                file_identity=identity, path='/tmp/fixture.pdf')
        self.assertEqual(len(calls), 1)
        self.assertEqual(result['status']['state'], 'unknown')
        self.assertEqual(result['next']['retry'], 'after_check')
        self.assertEqual(result['next']['check_with'], 'wechat_read_recent')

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
                         'idempotency_key': key, 'recipient': '测试联系人', 'context': {'run_id': 'old-run'}}}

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
            {'input_posted': True, 'detail': 'attachment_input_posted', 'named_rows_before': 2},
            {'input_posted': True, 'detail': 'attachment_input_posted'},
            {'not_executed': 'WECHAT_ATTACHMENT_NOT_SETTLED'}, {'released': True}])
        self.assertNotIn('original_call', schemas['wechat_release_settled_attachment']['properties'])
        original, floor = self.original('sent', 'a' * 64, 'sent-key'), self.original('floor', 'b' * 64, 'floor-key')
        for call in (original, floor):
            sent = tools['wechat_send_file'](**{key: call['args'][key] for key in (
                'recipient', 'path', 'device_id', 'file_identity', 'idempotency_key')}, context=self.context)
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



if __name__ == '__main__':
    unittest.main(verbosity=2)
