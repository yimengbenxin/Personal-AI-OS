"""Offline regression tests for the injectable Swift WeChat send transaction."""
import json
import hashlib
import importlib
import platform
import shlex
import shutil
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch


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
    var title: String
    var draft: String? = ""
    var titleAfterWrite: String?
    var titleBeforeFileVerify: String?
    var beforePaste: (() throws -> Void)?
    var writes = 0
    var sends = 0
    var pastes = 0

    init(_ title: String) { self.title = title }

    func snapshot() throws -> SendSnapshot {
        SendSnapshot(title: title, draft: draft, canSend: true)
    }
    func write(_ text: String) throws {
        writes += 1
        draft = text
        if let titleAfterWrite { title = titleAfterWrite }
    }
    func pressSend() throws { sends += 1 }
    func pasteFile(_ path: String, fileIdentity: AttachmentApproval, identity: any ChatIdentity) throws -> String {
        if let titleBeforeFileVerify { title = titleBeforeFileVerify }
        do {
            try identity.verify(snapshot())
            try require(draft == "", "WECHAT_DRAFT_MISMATCH")
            try beforePaste?()
            try fileIdentity.verify(path)
            pastes += 1
            return "verified_attachment_preview"
        } catch {
            throw SendPreInput(reason: sendReason(error))
        }
    }
}

func request(_ title: String, operation: String, text: String? = nil, path: String? = nil,
             fileIdentity: AttachmentApproval? = nil) -> SendRequest {
    SendRequest(identity: .init(display_name: title), operation: operation,
                content: .init(text: text, path: path, file_identity: fileIdentity))
}

func runCases() throws -> [[String: Any]] {
    let expected = "测试联系人"
    let text = "发送原文"
    let file = URL(fileURLWithPath: CommandLine.arguments[1])
    let approved = Data("approved".utf8)
    try approved.write(to: file)
    let fileIdentity = try AttachmentApproval.create(file.path)
    defer { try! fileIdentity.release() }
    let fileRequest = request(expected, operation: "message.file", path: file.path, fileIdentity: fileIdentity)

    let changed = SyntheticDriver(expected)
    changed.titleAfterWrite = "另一个聊天"
    let changedResult = sendTransaction(request(expected, operation: "message.text", text: text), changed)

    let same = SyntheticDriver(expected)
    let sameResult = sendTransaction(request(expected, operation: "message.text", text: text), same)

    let decorated = SyntheticDriver("测试·联系人")
    let decoratedResult = sendTransaction(request(expected, operation: "message.text", text: text), decorated)

    let wrongKind = SyntheticDriver(expected)
    let wrongKindResult = sendTransaction(request(expected, operation: "message.file", text: text), wrongKind)

    let unreadableDraft = SyntheticDriver(expected)
    unreadableDraft.draft = nil
    let unreadableDraftResult = sendTransaction(request(expected, operation: "message.text", text: text), unreadableDraft)

    let fileChanged = SyntheticDriver(expected)
    fileChanged.titleBeforeFileVerify = "另一个聊天"
    let fileChangedResult = sendTransaction(fileRequest, fileChanged)
    let validFile = SyntheticDriver(expected)
    let validFileResult = sendTransaction(fileRequest, validFile)

    // A different inode with identical approved bytes must still be refused.
    try approved.write(to: file, options: .atomic)
    let replacedFile = SyntheticDriver(expected)
    let replacedResult = sendTransaction(fileRequest, replacedFile)

    // In-place edits retain the inode and size; the digest must detect them.
    let inPlaceIdentity = try AttachmentApproval.create(file.path)
    defer { try! inPlaceIdentity.release() }
    let handle = try FileHandle(forWritingTo: file)
    try handle.write(contentsOf: Data("modified".utf8))
    try handle.close()
    let modifiedFile = SyntheticDriver(expected)
    let modifiedResult = sendTransaction(request(expected, operation: "message.file", path: file.path,
                                                  fileIdentity: inPlaceIdentity), modifiedFile)

    let finalIdentity = try AttachmentApproval.create(file.path)
    defer { try! finalIdentity.release() }
    let changedBeforePaste = SyntheticDriver(expected)
    changedBeforePaste.beforePaste = { try approved.write(to: file, options: .atomic) }
    let finalResult = sendTransaction(request(expected, operation: "message.file", path: file.path,
                                              fileIdentity: finalIdentity), changedBeforePaste)

    return [
        ["case": "title_changes_after_write", "result": changedResult, "writes": changed.writes,
         "sends": changed.sends, "pastes": changed.pastes],
        ["case": "title_stays_exact", "result": sameResult, "writes": same.writes,
         "sends": same.sends, "pastes": same.pastes],
        ["case": "decorated_title_is_not_exact", "result": decoratedResult, "writes": decorated.writes,
         "sends": decorated.sends, "pastes": decorated.pastes],
        ["case": "wrong_operation_content_kind", "result": wrongKindResult, "writes": wrongKind.writes,
         "sends": wrongKind.sends, "pastes": wrongKind.pastes],
        ["case": "unreadable_draft", "result": unreadableDraftResult, "writes": unreadableDraft.writes,
         "sends": unreadableDraft.sends, "pastes": unreadableDraft.pastes],
        ["case": "file_title_changes_before_paste", "result": fileChangedResult, "writes": fileChanged.writes,
         "sends": fileChanged.sends, "pastes": fileChanged.pastes],
        ["case": "valid_file", "result": validFileResult, "pastes": validFile.pastes, "sends": validFile.sends],
        ["case": "replaced_inode_same_bytes", "result": replacedResult, "pastes": replacedFile.pastes],
        ["case": "modified_same_inode_and_size", "result": modifiedResult, "pastes": modifiedFile.pastes],
        ["case": "changed_immediately_before_paste", "result": finalResult, "pastes": changedBeforePaste.pastes]
    ]
}

@main struct TestMain {
    static func main() throws {
        let data = try JSONSerialization.data(withJSONObject: runCases(), options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
    }
}
'''


@unittest.skipUnless(platform.system() == 'Darwin' and shutil.which('xcrun'),
                     'The native WeChat primitive uses AppKit and ApplicationServices.')
class WeChatSendTransaction(unittest.TestCase):
    def test_product_file_preparation_reserves_without_orphan_snapshot(self):
        with tempfile.TemporaryDirectory(prefix='wechat-prepare-reservation-') as folder:
            temporary = Path(folder)
            executable = temporary / 'ax-send'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                *[str(SCRIPT_DIR / name) for name in ('Support.swift', 'AX.swift', 'Send.swift', 'ax-send.swift')],
                str(stage_attachment_store(temporary)),
                '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)

            attachment = temporary / 'attachment.pdf'
            attachment.write_bytes(b'synthetic attachment for blocked preflight')
            home = temporary / 'owner-home'
            cache_key = (SCRIPT_DIR.parent / 'references/cache-key.txt').read_text().strip()
            installed = home / 'Library/Application Support/PersonalAIOS/wechat' / cache_key / 'ax-send'
            installed.parent.mkdir(parents=True)
            installed.symlink_to(executable)

            class FakeSSH:
                def __init__(self):
                    self.invocations = []
                    self.created = []

                def execute(self, command, **kwargs):
                    words = shlex.split(command)
                    separator = words.index('|')
                    payload = json.loads(words[2])
                    native_args = words[separator + 2:]
                    self.invocations.append({'payload': payload, 'native_args': native_args,
                                             'read_only': kwargs.get('read_only')})
                    completed = subprocess.run([words[separator + 1], *native_args], input=words[2],
                                               capture_output=True, text=True)
                    result = json.loads(completed.stdout) if completed.stdout else {}
                    self.invocations[-1]['result'] = result
                    if isinstance(result.get('file_identity'), dict):
                        self.created.append(result['file_identity'])
                    return {'returncode': completed.returncode, 'output': completed.stdout,
                            'stderr': completed.stderr}

            fake_ssh = FakeSSH()
            server = importlib.import_module('capability.packages.wechat-mac.server.server')
            owner_mac = importlib.import_module('integrations.hermes.personal_aios.owner_mac')
            channel_directory = importlib.import_module('gateway.channel_directory')
            binding = {'home': str(home), 'device_id': 'fixture_mac'}
            resolved_contexts = []

            def fake_resolve(context, device_id='', read_only=False):
                resolved_contexts.append(context)
                return binding

            @contextmanager
            def fake_environment(context, device_id, read_only=False):
                self.assertEqual(device_id, 'fixture_mac')
                yield fake_ssh

            with patch.object(channel_directory, 'load_directory', return_value={
                    'platforms': {'wechat': [{'name': '测试联系人'}]}}), \
                 patch.object(server, 'contact_search', return_value=None), \
                 patch.object(owner_mac, 'resolve', side_effect=fake_resolve), \
                 patch.object(owner_mac, 'environment', fake_environment):
                # The removed boundary switch is rejected; reserve_only is a typed true-only flag.
                malformed = [
                    {'path': str(attachment), 'reserve_only': False},
                    {'path': str(attachment), 'reserve_only': 1},
                    {'path': str(attachment), 'reserve_only': None},
                    {'path': str(attachment), 'require_delivery_boundary': False},
                    {'path': str(attachment), 'unexpected': True},
                ]
                for payload in malformed:
                    refused = subprocess.run([str(executable), '--inspect-file'], input=json.dumps(payload),
                                              check=True, capture_output=True, text=True)
                    self.assertEqual(json.loads(refused.stdout).get('not_executed'), 'WECHAT_SEND_CONTENT_INVALID')

                try:
                    reservations = []
                    source_sha256 = hashlib.sha256(attachment.read_bytes()).hexdigest()
                    for index in range(12):
                        prepared = server.prepare_call('wechat_send_file', {
                            'recipient': '测试联系人', 'path': str(attachment), 'context': {
                                'run_id': 'fixture_run', 'session_id': 'fixture_session',
                                'tool_call_id': f'prepare-{index}'}, 'preparation_id': f'{index:064x}'})
                        store = temporary / 'snapshot-store'
                        copies = sorted(path.name for path in store.iterdir() if path.name != '.lock') if store.exists() else []
                        native = fake_ssh.invocations[-1] if fake_ssh.invocations else {}
                        native_result = native.get('result', {})
                        reservation = (prepared.get('args') or {}).get('file_identity')
                        if reservation:
                            reservations.append(reservation)
                        evidence = json.dumps({'preparation': index + 1, 'prepared': prepared,
                            'native': native, 'uuid_copies': copies}, ensure_ascii=False, sort_keys=True)
                        self.assertIsInstance(reservation, dict, evidence)
                        self.assertEqual(reservation.get('source', {}).get('sha256'), source_sha256, evidence)
                        self.assertIsNone(reservation.get('snapshot'), evidence)
                        self.assertTrue(reservation.get('snapshot_path'), evidence)
                        self.assertEqual(native.get('payload'), {'path': str(attachment), 'reserve_only': True,
                                                                 'preparation_id': f'{index:064x}'}, evidence)
                        self.assertEqual(Path(reservation['snapshot_path']).parent.name, f'{index:064x}', evidence)
                        self.assertEqual(native.get('native_args'), ['--inspect-file'], evidence)
                        self.assertEqual(native_result.get('file_identity'), reservation, evidence)
                        self.assertIsNone(native_result.get('not_executed'), evidence)
                        self.assertEqual(copies, [], 'a lost preparation response must not leave an orphan snapshot: ' + evidence)
                    self.assertEqual(len(fake_ssh.invocations), 12)
                    self.assertEqual(len({row['snapshot_path'] for row in reservations}), 12,
                                     'each unacknowledged preparation owns a unique frozen reservation')
                    self.assertEqual({row['snapshot_path'] for row in reservations},
                                     {row['snapshot_path'] for row in fake_ssh.created})
                    self.assertEqual([context['tool_call_id'] for context in resolved_contexts],
                                     [f'prepare-{index}' for index in range(12)])
                finally:
                    # Clean every real test identity even when RED demonstrates the bug.
                    for identity in fake_ssh.created:
                        released = server.execute({'release_file': True, 'context': {},
                            'device_id': 'fixture_mac', 'file_identity': identity})
                        self.assertIs(released.get('released'), True)
                    store = temporary / 'snapshot-store'
                    copies = sorted(path.name for path in store.iterdir() if path.name != '.lock') if store.exists() else []
                    self.assertEqual(copies, [], 'reserve cleanup must remove any exact owner path')

    def test_native_file_inspection_without_gui_seals_bounded_bytes_before_approval(self):
        with tempfile.TemporaryDirectory(prefix='wechat-file-inspect-') as folder:
            temporary = Path(folder)
            executable = temporary / 'ax-send'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                *[str(SCRIPT_DIR / name) for name in ('Support.swift', 'AX.swift', 'Send.swift', 'ax-send.swift')],
                str(stage_attachment_store(temporary)),
                '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            attachment = temporary / 'attachment.pdf'
            content = b'synthetic approved attachment'
            attachment.write_bytes(content)

            approvals = []

            def inspect(path):
                result = subprocess.run([str(executable), '--inspect-file'], input=json.dumps({'path': str(path)}),
                                        check=True, capture_output=True, text=True)
                result = json.loads(result.stdout)
                if 'file_identity' in result:
                    approvals.append(result['file_identity'])
                return result

            try:
                before = inspect(attachment)['file_identity']
                self.assertEqual(before['source'], {
                    'device': attachment.stat().st_dev, 'inode': str(attachment.stat().st_ino),
                    'size': len(content), 'sha256': hashlib.sha256(content).hexdigest()})
                snapshot = Path(before['snapshot_path'])
                self.assertEqual(snapshot.read_bytes(), content)
                self.assertEqual(before['snapshot']['size'], before['source']['size'])
                self.assertEqual(snapshot.name, attachment.name)  # the recipient sees the original name
                self.assertNotEqual(before['source']['inode'], before['snapshot']['inode'])
                self.assertEqual(before['source']['sha256'], before['snapshot']['sha256'])
                replacement = temporary / 'replacement.pdf'
                replacement.write_bytes(content)
                replacement.replace(attachment)
                after = inspect(attachment)['file_identity']
                self.assertNotEqual(before['source']['inode'], after['source']['inode'])
                self.assertEqual(before['source']['sha256'], after['source']['sha256'])
                self.assertEqual(snapshot.read_bytes(), content)  # survives inspection process exit and source replacement
                forged = {**before, 'snapshot_path': after['snapshot_path']}
                refused = subprocess.run([str(executable), '--release-file'], input=json.dumps({'file_identity': forged}),
                                         check=True, capture_output=True, text=True)
                self.assertEqual(json.loads(refused.stdout).get('not_executed'), 'WECHAT_ATTACHMENT_CHANGED')
                self.assertTrue(snapshot.exists())
                self.assertTrue(Path(after['snapshot_path']).exists())
                symlink = temporary / 'link.pdf'
                symlink.symlink_to(attachment)
                self.assertEqual(inspect(symlink)['not_executed'], 'WECHAT_ATTACHMENT_UNAVAILABLE')
                with attachment.open('wb') as stream:
                    stream.truncate(25 * 1024 * 1024 + 1)
                self.assertEqual(inspect(attachment)['not_executed'], 'WECHAT_ATTACHMENT_TOO_LARGE')
            finally:
                replays = []
                for approval in approvals:
                    released = subprocess.run([str(executable), '--release-file'],
                                              input=json.dumps({'file_identity': approval}),
                                              check=True, capture_output=True, text=True)
                    self.assertEqual(json.loads(released.stdout), {'released': True})
                    replay = subprocess.run([str(executable), '--release-file'],
                                            input=json.dumps({'file_identity': approval}),
                                            check=True, capture_output=True, text=True)
                    replays.append(json.loads(replay.stdout))
                self.assertEqual(replays, [{'released': True}] * len(approvals), 'lost cleanup acknowledgements must be retryable')
            attachment.write_bytes(content)
            for _ in range(12):
                approval = inspect(attachment)['file_identity']
                self.assertEqual(Path(approval['snapshot_path']).read_bytes(), content)
                released = subprocess.run([str(executable), '--release-file'],
                                          input=json.dumps({'file_identity': approval}),
                                          check=True, capture_output=True, text=True)
                self.assertEqual(json.loads(released.stdout), {'released': True})
            self.assertEqual(sorted(p.name for p in (temporary / 'snapshot-store').iterdir()), ['.lock'])
            self.assertEqual(attachment.read_bytes(), content)

    def test_cli_preparation_refuses_a_full_store_and_names_each_holder(self):
        with tempfile.TemporaryDirectory(prefix='wechat-quota-') as folder:
            temporary = Path(folder)
            executable = temporary / 'ax-send'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                *[str(SCRIPT_DIR / name) for name in ('Support.swift', 'AX.swift', 'Send.swift', 'ax-send.swift')],
                str(stage_attachment_store(temporary)),
                '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            attachment = temporary / 'attachment.pdf'
            attachment.write_bytes(b'synthetic approved attachment')

            def native(mode, payload):
                result = subprocess.run([str(executable), mode], input=json.dumps(payload),
                                        check=True, capture_output=True, text=True)
                return json.loads(result.stdout)

            held = [native('--inspect-file', {'path': str(attachment)})['file_identity'] for _ in range(32)]
            refusal = native('--inspect-file', {'path': str(attachment), 'reserve_only': True, 'preparation_id': 'f' * 64})
            for identity in held:
                self.assertEqual(native('--release-file', {'file_identity': identity}), {'released': True})
            store = sorted(p.name for p in (temporary / 'snapshot-store').iterdir())
        self.assertEqual(refusal.get('not_executed'), 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT', refusal)
        self.assertEqual(refusal.get('occupied_preparation_ids'), sorted(Path(row['snapshot_path']).parent.name for row in held))
        self.assertNotIn('file_identity', refusal)
        self.assertEqual(store, ['.lock'])

    def test_release_waits_for_no_send_and_keeps_the_copy_while_one_runs(self):
        import fcntl
        with tempfile.TemporaryDirectory(prefix='wechat-release-lock-') as folder:
            temporary = Path(folder)
            executable = temporary / 'ax-send'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                *[str(SCRIPT_DIR / name) for name in ('Support.swift', 'AX.swift', 'Send.swift', 'ax-send.swift')],
                str(stage_attachment_store(temporary)),
                '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            attachment = temporary / 'attachment.pdf'
            attachment.write_bytes(b'synthetic approved attachment')

            def native(mode, payload):
                result = subprocess.run([str(executable), mode], input=json.dumps(payload),
                                        check=True, capture_output=True, text=True)
                return json.loads(result.stdout)

            approval = native('--inspect-file', {'path': str(attachment)})['file_identity']
            # The send lock lives beside the isolated store, as it lives beside the real one.
            with (temporary / 'send.lock').open('a+') as running_send:
                fcntl.flock(running_send, fcntl.LOCK_EX | fcntl.LOCK_NB)
                busy = native('--release-file', {'file_identity': approval})
                kept = Path(approval['snapshot_path']).exists()
            released = native('--release-file', {'file_identity': approval})
        self.assertEqual(busy, {'not_executed': 'WECHAT_SEND_BUSY'})
        self.assertTrue(kept, 'a release during a running send keeps the copy')
        self.assertEqual(released, {'released': True})

    def test_release_resumes_the_two_owned_interruption_stages(self):
        with tempfile.TemporaryDirectory(prefix='wechat-release-recovery-') as folder:
            temporary = Path(folder)
            executable = temporary / 'ax-send'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                *[str(SCRIPT_DIR / name) for name in ('Support.swift', 'AX.swift', 'Send.swift', 'ax-send.swift')],
                str(stage_attachment_store(temporary)),
                '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            attachment = temporary / 'attachment.pdf'
            attachment.write_bytes(b'synthetic approved attachment')

            def inspect():
                result = subprocess.run([str(executable), '--inspect-file'], input=json.dumps({'path': str(attachment)}),
                                        check=True, capture_output=True, text=True)
                return json.loads(result.stdout)['file_identity']

            def release(approval):
                result = subprocess.run([str(executable), '--release-file'],
                                        input=json.dumps({'file_identity': approval}),
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)

            first = inspect()
            first_file = Path(first['snapshot_path'])
            first_folder = first_file.parent
            subprocess.run(['chflags', '0', str(first_folder)], check=True)
            first_folder.chmod(0o700)
            self.assertEqual(first_file.stat().st_mode & 0o777, 0o400)
            first_result = release(first)
            first_removed = not first_folder.exists()

            second = inspect()
            second_file = Path(second['snapshot_path'])
            second_folder = second_file.parent
            subprocess.run(['chflags', '0', str(second_folder)], check=True)
            second_folder.chmod(0o700)
            subprocess.run(['chflags', '0', str(second_file)], check=True)
            second_file.chmod(0o600)
            second_file.unlink()
            self.assertFalse(second_file.exists())
            second_result = release(second)
            second_removed = not second_folder.exists()

            store = temporary / 'snapshot-store'
            if store.exists():
                subprocess.run(['chflags', '-R', '0', str(store)], check=True)
                subprocess.run(['chmod', '-R', 'u+rwX', str(store)], check=True)

        self.assertEqual(
            ((first_result, first_removed), (second_result, second_removed)),
            (({'released': True}, True), ({'released': True}, True)),
            'both approved interruption stages must resume and remove only their own folders',
        )

    def test_identity_and_operation_checks_precede_send_or_file_paste(self):
        with tempfile.TemporaryDirectory(prefix='wechat-send-test-') as folder:
            temporary = Path(folder)
            harness = temporary / 'main.swift'
            executable = temporary / 'send-transaction-tests'
            harness.write_text(SWIFT_HARNESS)
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-parse-as-library', '-module-cache-path', str(temporary / 'modules'),
                str(SCRIPT_DIR / 'Support.swift'), str(SCRIPT_DIR / 'Send.swift'),
                str(stage_attachment_store(temporary)),
                str(harness), '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            completed = subprocess.run([str(executable), str(temporary / 'attachment.pdf')],
                                       check=True, capture_output=True, text=True)

        cases = {row['case']: row for row in json.loads(completed.stdout)}
        self.assertEqual(cases['title_changes_after_write']['sends'], 0)
        self.assertEqual(cases['title_changes_after_write']['writes'], 1)
        self.assertEqual(cases['title_stays_exact']['sends'], 1)
        self.assertEqual(cases['decorated_title_is_not_exact']['writes'], 0)
        self.assertEqual(cases['decorated_title_is_not_exact']['sends'], 0)
        self.assertEqual(cases['wrong_operation_content_kind']['writes'], 0)
        self.assertEqual(cases['wrong_operation_content_kind']['sends'], 0)
        self.assertEqual(cases['unreadable_draft']['writes'], 0)
        self.assertEqual(cases['unreadable_draft']['sends'], 0)
        self.assertEqual(cases['unreadable_draft']['result'].get('not_executed'), 'WECHAT_DRAFT_MISMATCH')
        self.assertEqual(cases['file_title_changes_before_paste']['pastes'], 0)
        self.assertEqual(cases['file_title_changes_before_paste']['result'].get('not_executed'),
                         'WECHAT_CHAT_TITLE_MISMATCH')
        self.assertEqual(cases['valid_file']['pastes'], 1)
        self.assertEqual(cases['valid_file']['sends'], 0)
        self.assertEqual(cases['valid_file']['result']['error'], 'WECHAT_SEND_OUTCOME_UNKNOWN')
        for case in ('replaced_inode_same_bytes', 'modified_same_inode_and_size', 'changed_immediately_before_paste'):
            self.assertEqual(cases[case]['pastes'], 0, case)
            self.assertEqual(cases[case]['result'].get('not_executed'), 'WECHAT_ATTACHMENT_CHANGED', case)


if __name__ == '__main__':
    unittest.main(verbosity=2)
