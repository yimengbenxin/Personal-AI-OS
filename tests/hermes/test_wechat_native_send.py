"""The production NativeSend body with fake AX, clipboard and event delivery."""
import json
import os
import functools
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'integrations/hermes/personal_aios/errands/wechat/scripts'


@unittest.skipUnless(sys.platform == 'darwin', 'Mac native Swift target')
class NativeSendBinding(unittest.TestCase):
    @staticmethod
    @functools.lru_cache(maxsize=1)
    def probe():
        self = NativeSendBinding()
        source = (SCRIPTS / 'ax-send.swift').read_text().split('@main enum SendAX')[0]
        source = '\n'.join(line for line in source.splitlines() if not line.startswith('import '))
        ax_source = (SCRIPTS / 'AX.swift').read_text()
        ax_helpers = ax_source[ax_source.index('func attr'):ax_source.index('func axWindows')]
        ax_frame = ax_source[ax_source.index('func frame'):ax_source.index('// Capture a single window')]
        ax_helpers = '\n'.join(line for line in ax_helpers.splitlines() if not line.startswith('import '))
        ax_frame = '\n'.join(line for line in ax_frame.splitlines() if not line.startswith('import '))
        with tempfile.TemporaryDirectory(prefix='wechat-native-binding-', dir=os.environ['TMPDIR']) as folder:
            temporary = Path(folder)
            native = temporary / 'NativeSend.swift'
            native.write_text('import Foundation\nimport CoreFoundation\nimport CoreGraphics\n' + ax_helpers + '\n' + ax_frame + '\n' + source)
            support = temporary / 'Support.swift'
            support.write_text('''enum Failure: Error { case message(String) }
func require(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure.message(message) }
}
''')
            attachment = temporary / 'Attachment.swift'
            store_source = (SCRIPTS / 'Attachment.swift').read_text()
            store_needle = 'FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/PersonalAIOS/wechat/attachments").path'
            self.assertEqual(store_source.count(store_needle), 1, 'Isolate native attachment storage before compilation')
            attachment.write_text(store_source.replace(store_needle, json.dumps(str(temporary / 'snapshot-store'))))
            executable = temporary / 'native-send-probe'
            compiled = subprocess.run([
                'xcrun', 'swiftc', '-module-cache-path', str(temporary / 'modules'),
                str(support), str(SCRIPTS / 'Send.swift'), str(attachment), str(native),
                str(ROOT / 'tests/hermes/fixtures/wechat-native-send.swift'), '-o', str(executable),
            ], capture_output=True, text=True)
            self.assertEqual(compiled.returncode, 0, compiled.stderr)
            result = subprocess.run([str(executable), str(temporary / 'attachment.pdf')],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_native_file_send_and_title_mismatch_restore_clipboard(self):
        cases = self.probe()
        file = cases['file']
        self.assertEqual(file['result']['outcome'], 'sent')
        self.assertEqual(file['actions'].count('file_paste'), 1)
        self.assertEqual(file['actions'].count('send'), 1)
        self.assertEqual(Path(file['consumed']).name, 'attachment.pdf')
        mismatch = cases['title_mismatch']
        self.assertEqual(mismatch['result']['not_executed'], 'WECHAT_CHAT_TITLE_MISMATCH')
        self.assertNotIn('write', mismatch['actions'])
        self.assertNotIn('send', mismatch['actions'])
        self.assertTrue(mismatch['clipboard_restored'])

    def test_title_is_read_from_the_front_main_window_and_other_front_windows_get_no_keys(self):
        cases = self.probe()
        self.assertEqual(cases['larger_window_behind']['outcome'], 'sent')
        other = cases['other_window_front']
        self.assertEqual(other['result']['not_executed'], 'WECHAT_MAIN_WINDOW_NOT_FRONT')
        self.assertEqual(other['actions'], ['activate'])

    def test_ax_matched_window_prefers_ax_title_and_focuses_only_after_title_match(self):
        cases = self.probe()
        matched = cases['ax_matched_send']
        self.assertEqual(matched['result']['outcome'], 'sent')
        self.assertIn('focus', matched['actions'])
        self.assertLess(matched['actions'].index('focus'), matched['actions'].index('write'))
        mismatch = cases['ax_matched_mismatch']
        self.assertEqual(mismatch['result']['not_executed'], 'WECHAT_CHAT_TITLE_MISMATCH')
        self.assertEqual(mismatch['result']['observed_title'], 'B')
        self.assertNotIn('focus', mismatch['actions'])
        self.assertNotIn('write', mismatch['actions'])
        self.assertNotIn('send', mismatch['actions'])

    def test_attachment_snapshot_lifecycle_is_independent_of_blocked_input(self):
        lifecycle = self.probe()['lifecycle']
        self.assertEqual(lifecycle['changed_before_send'], 'changed before send')
        self.assertEqual(lifecycle['delayed_read']['bytes'], 'approved')
        self.assertFalse(lifecycle['delayed_read']['uses_source_path'])
        for check in ('sealed', 'file_not_immutable', 'write_refused', 'replace_refused', 'unlink_refused'):
            self.assertTrue(lifecycle['delayed_read'][check])
        self.assertEqual(lifecycle['quota']['reason'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(lifecycle['released']['remaining'], ['.lock'])
        self.assertEqual(lifecycle['released']['source_bytes'], 'modified')
        self.assertEqual(lifecycle['sent'].count('send'), 1)
        self.assertEqual(self.probe()['release'], {'busy': 'WECHAT_SEND_BUSY', 'retained': True,
                                                  'released': True, 'remaining': False})

    def test_settled_release_still_requires_one_new_exact_row_that_says_sent(self):
        settled = self.probe()['settled']
        self.assertEqual(settled.pop('old_plus_sent'), 'SETTLED')
        self.assertEqual(settled.pop('unexposed_draft_old_row'), 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        self.assertEqual(settled.pop('unexposed_draft_new_row'), 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        for case, reason in settled.items():
            with self.subTest(case=case):
                self.assertEqual(reason, 'WECHAT_ATTACHMENT_NOT_SETTLED')

    def test_existing_copies_still_expire_and_respect_quotas(self):
        cases = self.probe()
        quota = cases['quota']
        self.assertEqual(quota['refusal'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(quota['occupied'], sorted(quota['held']))
        self.assertEqual(len(quota['occupied']), 32)
        self.assertEqual(quota['approved_before_full'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(quota['full_count'], 32)
        self.assertTrue(quota['replacement_replayed'])
        self.assertEqual(quota['in_draft'], 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        self.assertEqual(quota['other_chat'], 'WECHAT_ATTACHMENT_CHAT_NOT_VISIBLE')
        self.assertEqual(quota['remaining'], ['.lock'])
        concurrent = cases['concurrent_quota']
        self.assertEqual(concurrent['count'], 32)
        self.assertEqual(concurrent['results'], ['CREATED', 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT'])
        self.assertEqual(concurrent['room_count'], 2)
        self.assertEqual(concurrent['room_results'], ['CREATED', 'CREATED'])
        expiry = cases['expiry']
        self.assertEqual([row['index'] for row in expiry['rows']], list(range(1, 41)))
        self.assertEqual(expiry['rows'][19]['held'], 20)
        self.assertEqual(expiry['rows'][20]['held'], 1)
        self.assertLessEqual(expiry['peak'], 32)
        self.assertEqual(expiry['count_cap'], '33:WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(expiry['size_cap'], '3:WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(expiry['delayed_size_cap'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(expiry['remaining'], ['.lock'])


if __name__ == '__main__':
    unittest.main()
