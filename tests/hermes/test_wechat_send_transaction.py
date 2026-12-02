"""Offline regression tests for the injectable Swift WeChat send transaction."""
import json
import platform
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT_DIR = ROOT / 'integrations/hermes/personal_aios/errands/wechat/scripts'


def stage_attachment_store(temporary):
    source = (SCRIPT_DIR / 'Attachment.swift').read_text()
    needle = 'FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/PersonalAIOS/wechat/attachments").path'
    if source.count(needle) != 1:
        raise AssertionError('Native attachment store must be isolated before compilation')
    staged = temporary / 'Attachment.swift'
    staged.write_text(source.replace(needle, json.dumps(str(temporary / 'snapshot-store'))))
    return staged


SWIFT_HARNESS = r'''
import Foundation
final class SyntheticDriver: SendDriver {
    let title: String
    var snapshots = 0, writes = 0, sends = 0
    var sendOutcome = "sent"
    init(_ title: String) { self.title = title }
    func snapshot() throws -> SendSnapshot {
        snapshots += 1; return .init(title: title, draft: nil, canSend: true, chat: ["content_exposed": true, "chat_titles": [title]])
    }
    func write(_ text: String) throws { writes += 1 }
    func pressSend() throws { sends += 1 }
    func pasteFile(_ path: String, fileIdentity: AttachmentApproval) throws -> String { "posted" }
}
@main struct TestMain {
    static func main() throws {
        let send = SendRequest(target: "联系人", operation: "message.text", content: .init(text: "消息", path: nil))
        let read = SendRequest(target: "联系人", operation: "chat.read", content: .init(text: nil, path: nil))
        var rows: [[String: Any]] = []
        for (name, request, driver) in [("ok", send, SyntheticDriver("联系人")), ("wrong", send, SyntheticDriver("别人")),
                                        ("read", read, SyntheticDriver("联系人")), ("read_wrong", read, SyntheticDriver("别人"))] {
            let result = sendTransaction(request, driver)
            rows.append(["case": name, "result": result, "checks": driver.snapshots, "writes": driver.writes, "sends": driver.sends])
        }
        print(String(data: try JSONSerialization.data(withJSONObject: rows), encoding: .utf8)!)
    }
}
'''


@unittest.skipUnless(platform.system() == 'Darwin' and shutil.which('xcrun'),
                     'The native WeChat primitive uses AppKit and ApplicationServices.')
class WeChatSendTransaction(unittest.TestCase):
    def test_one_title_check_before_sending(self):
        with tempfile.TemporaryDirectory(prefix='wechat-send-test-') as folder:
            temporary = Path(folder)
            harness, executable = temporary / 'main.swift', temporary / 'send-transaction-tests'
            harness.write_text(SWIFT_HARNESS)
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-parse-as-library', '-module-cache-path', str(temporary / 'modules'),
                str(SCRIPT_DIR / 'Support.swift'), str(SCRIPT_DIR / 'Send.swift'),
                str(stage_attachment_store(temporary)), str(harness), '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stderr)
            completed = subprocess.run([str(executable)], check=True, capture_output=True, text=True)
        cases = {row['case']: row for row in json.loads(completed.stdout)}
        self.assertEqual((cases['ok']['checks'], cases['ok']['writes'], cases['ok']['sends']), (1, 1, 1))
        self.assertEqual(cases['ok']['result']['outcome'], 'sent')
        self.assertEqual(cases['wrong']['result']['not_executed'], 'WECHAT_CHAT_TITLE_MISMATCH')
        self.assertEqual(cases['wrong']['sends'], 0)
        self.assertEqual(cases['wrong']['writes'], 0)
        # Reading a named chat verifies the same title and never writes or sends.
        self.assertEqual(cases['read']['result']['chat_title'], '联系人')
        self.assertTrue(cases['read']['result']['content_exposed'])
        self.assertEqual(cases['read_wrong']['result']['not_executed'], 'WECHAT_CHAT_TITLE_MISMATCH')
        for case in ('read', 'read_wrong'):
            self.assertEqual((cases[case]['writes'], cases[case]['sends']), (0, 0))


if __name__ == '__main__':
    unittest.main(verbosity=2)
