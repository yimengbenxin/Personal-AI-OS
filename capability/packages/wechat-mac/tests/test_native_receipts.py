"""Offline native outcome and replay contracts; no Mac transport is imported or called."""
from contextlib import contextmanager
import importlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch


class NativeReceipts(unittest.TestCase):
    def setUp(self):
        self.server = importlib.import_module('capability.packages.wechat-mac.server.server')
        owner = types.ModuleType('integrations.hermes.personal_aios.owner_mac')
        owner.OwnerMacUnbound = type('OwnerMacUnbound', (RuntimeError,), {})
        environment = types.ModuleType('tools.environments.base')
        environment.EnvironmentConnectionError = type('EnvironmentConnectionError', (RuntimeError,), {})
        constants = types.ModuleType('hermes_constants')
        constants.get_hermes_home = Mock(side_effect=AssertionError('An isolated calls directory is required'))
        modules = patch.dict(sys.modules, {owner.__name__: owner, environment.__name__: environment,
                                          constants.__name__: constants})
        modules.start()
        self.addCleanup(modules.stop)

    def test_unknown_file_input_and_after_check_never_repeat_the_send(self):
        with tempfile.TemporaryDirectory() as directory:
            tools = {}
            host = types.SimpleNamespace(add=lambda name, fn, *unused: tools.update({name: fn}))
            transport = Mock(side_effect=[{'error': 'WECHAT_SEND_OUTCOME_UNKNOWN', 'input_posted': True},
                                          {'not_executed': 'SYNTHETIC_READ_UNAVAILABLE'}])
            self.server.register(host, transport=transport, directory=directory)
            args = dict(path='/synthetic/input.pdf', recipient='wechat:id:synthetic',
                        context={}, idempotency_key='original')
            first = tools['wechat_send_file'](**args)
            self.assertEqual(first['status']['state'], 'unknown')
            self.assertEqual(first['next']['check_with'], 'wechat_read_recent')
            self.assertEqual(first['effects'][0]['verification'], 'unknown')
            transport.side_effect = None
            transport.return_value = {'not_executed': 'SYNTHETIC_READ_UNAVAILABLE'}
            self.assertEqual(tools['wechat_send_file'](**args)['status'], first['status'])
            sent = [call for call in transport.call_args_list if not call.args[0].get('read_recent')]
            self.assertEqual(len(sent), 1)


@unittest.skipUnless(sys.platform == 'darwin', 'Mac native Swift target')
class NativeAttachmentRelease(unittest.TestCase):
    def test_unreadable_draft_children_keep_copy_until_settled(self):
        root = Path(__file__).resolve().parents[4]
        scripts = root / 'integrations/hermes/personal_aios/errands/wechat/scripts'
        ax = (scripts / 'AX.swift').read_text()
        native = (scripts / 'ax-send.swift').read_text().split('@main enum SendAX')[0].replace('CGWindowListCopyWindowInfo(', 'fakeWindowInfo(')
        sources = (ax[ax.index('func attr'):ax.index('func axWindows')], ax[ax.index('func frame'):ax.index('// Capture a single window')], native)
        native = '\n'.join('\n'.join(line for line in part.splitlines() if not line.startswith('import '))
                           for part in sources)
        fixture = (root / 'tests/hermes/fixtures/wechat-native-send.swift').read_text().split('@main enum Probe')[0]
        fixture += r'''
@main enum ReleaseProbe {
    static func main() throws {
        let path = CommandLine.arguments[1]
        try Data("approved".utf8).write(to: URL(fileURLWithPath: path))
        let id = String(repeating: "c", count: 64)
        let identity = try AttachmentApproval.reserve(path, id).materialize(path)
        let request = try JSONSerialization.data(withJSONObject: ["path": path, "preparation_id": id, "settled_in": "A", "named_rows_before": 1])
        reset(); setReadableEmpty()
        setChildren(messageList, [row([message(identity.name), label("已发送")]),
                                  row([message(identity.name), label("已发送")])])
        chatInput.statuses[kAXChildrenAttribute] = .attributeUnsupported
        var refusal = ""
        do { _ = try AttachmentApproval.command(["--release-file"], request, settled: NativeSend.requireSettled) }
        catch { refusal = sendReason(error) }
        let retained = FileManager.default.fileExists(atPath: identity.snapshot_path)
        chatInput.statuses[kAXChildrenAttribute] = nil
        let released = try AttachmentApproval.command(["--release-file"], request, settled: NativeSend.requireSettled)!
        print(String(data: try JSONSerialization.data(withJSONObject: ["refusal": refusal, "retained": retained,
            "released": released["released"]!, "remaining": FileManager.default.fileExists(atPath: identity.snapshot_path)]), encoding: .utf8)!)
    }
}
'''
        with tempfile.TemporaryDirectory(prefix='wechat-release-') as folder:
            tmp = Path(folder)
            (tmp / 'Native.swift').write_text('import Foundation\nimport CoreFoundation\nimport CoreGraphics\n' + native)
            (tmp / 'Fixture.swift').write_text(fixture)
            (tmp / 'Support.swift').write_text('enum Failure: Error { case message(String) }\n'
                'func require(_ condition: Bool, _ message: String) throws { if !condition { throw Failure.message(message) } }\n')
            attachment = (scripts / 'Attachment.swift').read_text()
            store = 'FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/PersonalAIOS/wechat/attachments").path'
            self.assertEqual(attachment.count(store), 1)
            (tmp / 'Attachment.swift').write_text(attachment.replace(store, json.dumps(str(tmp / 'store'))))
            compiled = subprocess.run(['xcrun', 'swiftc', '-module-cache-path', str(tmp / 'modules'),
                str(tmp / 'Support.swift'), str(scripts / 'Send.swift'), str(tmp / 'Attachment.swift'),
                str(tmp / 'Native.swift'), str(tmp / 'Fixture.swift'), '-o', str(tmp / 'probe')], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stderr)
            result = subprocess.run([str(tmp / 'probe'), str(tmp / 'input.pdf')], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {'refusal': 'WECHAT_ATTACHMENT_STILL_IN_DRAFT',
                'retained': True, 'released': True, 'remaining': False})


class Application(unittest.TestCase):
    def setUp(self):
        self.server = importlib.import_module('capability.packages.wechat-mac.server.server')
        self.application = importlib.import_module('capability.packages.wechat-mac.server.application')
        self.env = Mock()
        @contextmanager
        def environment(*args, **kwargs):
            self.binding = (args, kwargs)
            yield self.env
        owner = types.ModuleType('integrations.hermes.personal_aios.owner_mac')
        owner.environment = environment
        owner.resolve = Mock(return_value={'home': '/synthetic', 'device_id': 'paired'})
        owner.OwnerMacUnbound = type('OwnerMacUnbound', (RuntimeError,), {})
        base = types.ModuleType('tools.environments.base')
        base.EnvironmentConnectionError = type('EnvironmentConnectionError', (RuntimeError,), {})
        constants = types.ModuleType('hermes_constants')
        constants.get_hermes_home = Mock(side_effect=AssertionError('Use isolated directory'))
        modules = patch.dict(sys.modules, {owner.__name__: owner, base.__name__: base,
                                          constants.__name__: constants})
        modules.start()
        self.addCleanup(modules.stop)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.tools = {}
        host = types.SimpleNamespace(add=lambda name, fn, *unused: self.tools.update({name: fn}))
        self.transport = Mock()
        self.server.register(host, transport=self.transport, directory=self.folder.name)

    def test_only_explicit_open_launches_in_background_with_write_binding(self):
        self.env.execute.return_value = {'returncode': 0, 'output': ''}
        result = self.tools['wechat_open'](context={'run_id': 'synthetic'}, device_id='paired')
        self.assertEqual(self.binding, (({'run_id': 'synthetic'}, 'paired'), {'read_only': False}))
        self.env.execute.assert_called_once_with('/usr/bin/open -g -b com.tencent.xinWeChat',
                                                timeout=30, bounded_capture=True)
        self.assertEqual(result['status']['state'], 'succeeded')
        self.assertEqual(result['effects'][0]['kind'], 'workspace')
        self.assertEqual(result['effects'][0]['verification'], 'service_ack')
        self.transport.assert_not_called()

    def test_launch_failure_and_lost_ack_are_not_success(self):
        for raw, expected in [({'returncode': 1, 'output': 'not installed'}, 'failed'),
                              ({'returncode': 255, 'output': ''}, 'unknown'),
                              ({'returncode': 0, 'output': '', 'hermes_timed_out': True}, 'unknown')]:
            with self.subTest(raw=raw):
                self.env.execute.return_value = raw
                result = self.tools['wechat_open'](context={})
                self.assertEqual(result['status']['state'], expected)
                self.assertEqual([row['verification'] for row in result['effects']],
                                 ['unknown'] if expected == 'unknown' else [])

    def test_launch_timeout_allows_new_open_but_send_checks_stay_unknown(self):
        self.env.execute.return_value = {'returncode': 255, 'output': ''}
        first = self.tools['wechat_open'](context={}, idempotency_key='first')
        self.assertEqual(first['next']['retry'], 'allowed')
        self.env.execute.return_value = {'returncode': 0, 'output': ''}
        self.assertEqual(self.tools['wechat_open'](context={}, idempotency_key='new')['status']['state'], 'succeeded')
        self.assertEqual(self.env.execute.call_count, 2)
        self.transport.return_value = {'returncode': 0, 'output': json.dumps({'ok': True,
            'content_exposed': True, 'windows': [{'content_exposed': True}]})}
        result = self.tools['wechat_read_recent'](context={}, check_for='send-ref')
        self.assertEqual(result['status']['state'], 'succeeded')

    def test_closed_read_offers_open_without_launch(self):
        raw = {'returncode': 1, 'output': json.dumps({'ok': False, 'error': 'message("WeChat is not running")'})}
        self.transport.return_value = raw
        read = self.tools['wechat_read_recent'](context={})
        self.assertEqual(read['status']['reason_code'], 'WECHAT_APPLICATION_NOT_OPEN')
        self.assertEqual(read['next']['check_with'], 'wechat_open')
        self.env.execute.assert_not_called()

    def test_native_read_remains_passive_on_closed_application(self):
        raw = {'returncode': 1, 'output': json.dumps({'ok': False, 'error': 'message("WeChat is not running")'})}
        self.env.execute.return_value = raw
        observed = self.server.execute({'read_recent': True, 'context': {}, 'device_id': 'paired'})
        self.assertEqual(observed, raw)
        self.assertEqual(self.binding, (({}, 'paired'), {'read_only': True}))
        command = self.env.execute.call_args.args[0]
        self.assertIn('/ax-read', command)
        self.assertNotIn('/usr/bin/open', command)

    def test_read_of_a_named_chat_opens_and_verifies_it_or_fails(self):
        # 11-09: a read for one person returned succeeded with whichever chat was in front.
        self.transport.side_effect = self.server.execute
        observed = {'ok': True, 'chat_title': '示例好友', 'content_exposed': True,
                    'windows': [{'content_exposed': True, 'chat_titles': ['示例好友'], 'recent_visible_messages': ['示例群']}]}
        self.env.execute.return_value = {'returncode': 0, 'output': json.dumps(observed)}
        read = self.tools['wechat_read_recent'](context={}, recipient='示例好友')
        command = self.env.execute.call_args.args[0]
        self.assertEqual(self.binding, (({}, 'paired'), {'read_only': False}))
        self.assertIn("/ax-send'", command)
        self.assertIn(json.dumps({'target': '示例好友', 'operation': 'chat.read', 'content': {}}, ensure_ascii=False), command)
        self.assertEqual(read['status']['state'], 'succeeded')
        self.assertIn({'key': 'verified_chat_title', 'text': '示例好友', 'provenance': 'observed'}, read['content'])
        self.env.execute.return_value = {'returncode': 0, 'output': json.dumps(
            {'not_executed': 'WECHAT_CHAT_TITLE_MISMATCH', 'observed_title': '文件传输助手'}, ensure_ascii=False)}
        wrong = self.tools['wechat_read_recent'](context={}, recipient='示例好友')
        self.assertEqual((wrong['status']['state'], wrong['status']['reason_code']), ('failed', 'WECHAT_CHAT_TITLE_MISMATCH'))
        self.assertIn({'key': 'open_chat_title', 'text': '文件传输助手', 'provenance': 'observed'}, wrong['content'])

    def test_send_refused_by_the_title_check_reports_the_open_chat(self):
        # 11-10: two replies after a file send failed the title check with no record of which chat was open (RQ-312).
        self.transport.side_effect = [{'not_executed': 'WECHAT_CHAT_TITLE_MISMATCH', 'observed_title': '文件传输助手'}]
        failed = self.tools['wechat_reply'](context={}, recipient='示例好友', text='好的', idempotency_key='title')
        self.assertEqual((failed['status']['state'], failed['status']['reason_code']), ('failed', 'WECHAT_CHAT_TITLE_MISMATCH'))
        self.assertIn({'key': 'open_chat_title', 'text': '文件传输助手', 'provenance': 'observed'}, failed['content'])

    def test_closed_send_retry_uses_new_call_and_keeps_old_idempotent_receipt(self):
        args = dict(context={}, recipient='A', text='hi')
        self.transport.side_effect = [{'not_executed': 'WeChat is not running'},
                                      {'not_executed': 'WECHAT_BACKGROUND_PREVIEW_UNAVAILABLE'}]
        failed = self.tools['wechat_send_text'](**args, idempotency_key='closed')
        self.assertEqual(failed['status']['reason_code'], 'WECHAT_APPLICATION_NOT_OPEN')
        self.env.execute.return_value = {'returncode': 0, 'output': ''}
        self.tools['wechat_open'](context={})
        replay = self.tools['wechat_send_text'](**args, idempotency_key='closed')
        self.assertEqual(replay, failed)
        retried = self.tools['wechat_send_text'](**args, idempotency_key='after-open')
        self.assertEqual(retried['status']['reason_code'], 'WECHAT_BACKGROUND_PREVIEW_UNAVAILABLE')
        self.assertEqual(self.transport.call_count, 2)


if __name__ == '__main__':
    unittest.main()
