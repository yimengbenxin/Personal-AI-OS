"""The production NativeSend body with fake AX, clipboard and event delivery."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'integrations/hermes/personal_aios/errands/wechat/scripts'


@unittest.skipUnless(sys.platform == 'darwin', 'Mac native Swift target')
class NativeSendBinding(unittest.TestCase):
    def probe(self):
        source = (SCRIPTS / 'ax-send.swift').read_text().split('@main enum SendAX')[0]
        source = '\n'.join(line for line in source.splitlines() if not line.startswith('import '))
        ax_source = (SCRIPTS / 'AX.swift').read_text()
        ax_helpers = ax_source[ax_source.index('func attr'):ax_source.index('func axWindows')]
        ax_frame = ax_source[ax_source.index('func frame'):]
        ax_helpers = '\n'.join(line for line in ax_helpers.splitlines() if not line.startswith('import '))
        ax_frame = '\n'.join(line for line in ax_frame.splitlines() if not line.startswith('import '))
        needle = 'try fileIdentity.verify(path)'
        self.assertEqual(source.count(needle), 1)
        source = source.replace(needle, needle + '; try duringVerification?()')
        with tempfile.TemporaryDirectory(prefix='wechat-native-binding-') as folder:
            temporary = Path(folder)
            native = temporary / 'NativeSend.swift'
            native.write_text('import Foundation\nimport CoreFoundation\n' + ax_helpers + '\n' + ax_frame + '\n' + source)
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

    def test_changes_during_slow_file_verification_cannot_redirect_the_paste(self):
        cases = self.probe()
        for case in ('title_during_hash', 'window_during_hash', 'input_during_hash', 'clipboard_during_hash'):
            with self.subTest(case=case):
                self.assertNotIn('paste_queued', cases[case]['actions'], case)
                self.assertNotIn('send', cases[case]['actions'], case)
                self.assertIn('refused', cases[case])
        lifecycle = cases['lifecycle']
        self.assertEqual(lifecycle['delayed_read']['bytes'], 'approved')
        self.assertFalse(lifecycle['delayed_read']['uses_source_path'])
        self.assertTrue(lifecycle['delayed_read']['sealed'])
        self.assertTrue(lifecycle['delayed_read']['write_refused'])
        self.assertTrue(lifecycle['delayed_read']['replace_refused'])
        self.assertTrue(lifecycle['delayed_read']['unlink_refused'])
        self.assertEqual(lifecycle['quota']['reason'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(lifecycle['released']['remaining'], ['.lock'])
        self.assertEqual(lifecycle['released']['source_bytes'], 'modified')

    def test_valid_structured_file_send_uses_the_existing_paste_primitive(self):
        cases = self.probe()
        observed = cases['same_target']
        self.assertEqual(observed['boundary'], 'verified_attachment_preview', observed)
        self.assertEqual(observed['consumed_path'], observed['snapshot_path'], observed)
        snapshot = Path(observed['snapshot_path'])
        self.assertEqual(snapshot.name, 'attachment.pdf', 'the recipient sees the original file name')
        self.assertNotEqual(snapshot.parent.name, 'attachment.pdf', observed)
        self.assertEqual(observed['actions'][0:2], ['click', 'paste_queued'], observed)
        self.assertTrue(observed['actions'][2].startswith('paste_consumed:'), observed)
        self.assertEqual(observed['actions'].count('send'), 1, observed)
        self.assertEqual(cases['clipboard_before_consume']['actions'].count('send'), 0)
        self.assertIn('WECHAT_CLIPBOARD_CHANGED_AFTER_PASTE',
                      cases['clipboard_before_consume']['result']['detail'])
        self.assertEqual(cases['chat_after_paste']['actions'].count('send'), 0)
        self.assertIn('WECHAT_CHAT_TITLE_MISMATCH', cases['chat_after_paste']['result']['detail'])
        self.assertEqual(cases['extra_after_paste']['actions'].count('send'), 0)
        self.assertIn('WECHAT_ATTACHMENT_PREVIEW_MISMATCH', cases['extra_after_paste']['result']['detail'])
        self.assertEqual(cases['button_named_after_paste']['actions'].count('send'), 1,
                         cases['button_named_after_paste'])
        self.assertEqual(cases['button_named_after_paste']['result'].get('detail'),
                         'verified_attachment_preview')
        self.assertEqual(cases['button_extra_after_paste']['actions'].count('send'), 0,
                         cases['button_extra_after_paste'])
        self.assertEqual(cases['button_extra_after_paste']['result'].get('error'),
                         'WECHAT_SEND_OUTCOME_UNKNOWN')
        for case in ('partial_after_paste', 'children_error_after_paste'):
            with self.subTest(case=case):
                self.assertEqual(cases[case]['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN')
                self.assertEqual(cases[case]['actions'].count('send'), 0, cases[case])
        self.assertEqual(cases['direct_send_after_paste']['result']['detail'], 'possible_direct_paste_send')
        self.assertEqual(cases['direct_send_after_paste']['actions'].count('send'), 0)

    def test_queued_paste_cannot_consume_another_chat_or_clipboard(self):
        cases = self.probe()
        for case in ('chat_after_paste', 'clipboard_before_consume'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertTrue(observed['pending'], observed)
                self.assertIn('paste_queued', observed['actions'], observed)
                self.assertEqual(observed['actions'].count('send'), 0, observed)
                self.assertEqual(observed['result'].get('input_posted'), True)
                self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN')

    def test_wholly_unreadable_input_keeps_the_n15_floor_and_records_unknown(self):
        cases = self.probe()
        for case in ('unreadable_after_paste', 'unsupported_after_paste'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN')
                self.assertIs(observed['result'].get('input_posted'), True)
                self.assertEqual(observed['result'].get('detail'), 'input_unexposed_n15_floor')
                self.assertEqual(observed['actions'].count('send'), 1)
        for case in ('query_error_after_paste', 'invalid_type_after_paste', 'empty_after_paste'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN')
                self.assertEqual(observed['actions'].count('send'), 0)

    def test_n15_floor_requires_an_input_with_no_child_at_all(self):
        cases = self.probe()
        for case in ('unreadable_child_before_paste', 'readable_child_before_paste'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertEqual(observed['result'], {'not_executed': 'WECHAT_DRAFT_NOT_EMPTY'}, observed)
                self.assertNotIn('paste_queued', observed['actions'], observed)
                self.assertEqual(observed['actions'].count('send'), 0, observed)
        observed = cases['unreadable_child_after_paste']
        self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN', observed)
        self.assertIs(observed['result'].get('input_posted'), True, observed)
        self.assertNotEqual(observed['result'].get('detail'), 'input_unexposed_n15_floor', observed)
        self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_preview_needs_exactly_one_attachment_leaf(self):
        observed = self.probe()['extra_empty_leaf_after_paste']
        self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN', observed)
        self.assertIn('WECHAT_ATTACHMENT_PREVIEW_MISMATCH', observed['result'].get('detail', ''), observed)
        self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_exposed_preview_size_must_match_the_approved_bytes(self):
        cases = self.probe()
        self.assertEqual(cases['sized_after_paste']['result'].get('detail'), 'verified_attachment_preview', cases['sized_after_paste'])
        self.assertEqual(cases['sized_after_paste']['actions'].count('send'), 1)
        observed = cases['missized_after_paste']
        self.assertIn('WECHAT_ATTACHMENT_PREVIEW_MISMATCH', observed['result'].get('detail', ''), observed)
        self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_a_close_button_is_draft_evidence_and_its_subtree_counts(self):
        cases = self.probe()
        with self.subTest(case='close_only_before_paste'):
            observed = cases['close_only_before_paste']
            self.assertEqual(observed['result'], {'not_executed': 'WECHAT_DRAFT_NOT_EMPTY'}, observed)
            self.assertNotIn('paste_queued', observed['actions'], observed)
        for case in ('hidden_under_close_after_paste', 'two_closes_after_paste'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN', observed)
                self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_direct_paste_send_is_seen_by_row_growth_even_with_a_same_named_history(self):
        cases = self.probe()
        for case in ('direct_send_after_paste', 'direct_send_with_history', 'direct_send_with_history_unexposed'):
            with self.subTest(case=case):
                observed = cases[case]
                self.assertEqual(observed['result'].get('detail'), 'possible_direct_paste_send', observed)
                self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_ax_children_query_failure_is_not_misclassified_as_unreadable_floor(self):
        observed = self.probe()['children_error_after_paste']
        self.assertEqual(observed['result'].get('error'), 'WECHAT_SEND_OUTCOME_UNKNOWN')
        self.assertEqual(observed['actions'].count('send'), 0, observed)

    def test_twelve_normal_sends_release_settled_copies_without_an_owner_card(self):
        cycles = self.probe()['cycles']
        self.assertEqual([row['index'] for row in cycles], list(range(1, 13)))
        for row in cycles:
            with self.subTest(index=row['index']):
                self.assertEqual(row['result'], {
                    'error': 'WECHAT_SEND_OUTCOME_UNKNOWN', 'input_posted': True,
                    'detail': 'verified_attachment_preview'}, row)
                self.assertEqual(row['actions'].count('send'), 1, row)
                self.assertEqual(row['uploading'], 'WECHAT_ATTACHMENT_NOT_SETTLED', 'an uploading file keeps its copy')
                self.assertEqual(row['remaining'], ['.lock'], row)
                self.assertEqual(row['name'], 'attachment.pdf')

    def test_settled_release_fails_closed_unless_one_new_exact_row_says_sent(self):
        settled = self.probe()['settled']
        self.assertEqual(settled.pop('old_plus_sent'), 'SETTLED')
        self.assertEqual(settled.pop('unexposed_draft_old_row'), 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        self.assertEqual(settled.pop('unexposed_draft_new_row'), 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        for case, reason in settled.items():
            with self.subTest(case=case):
                self.assertEqual(reason, 'WECHAT_ATTACHMENT_NOT_SETTLED')

    def test_forty_floor_sends_release_their_copies_after_24_hours_without_a_card(self):
        floor = self.probe()['floor']
        self.assertEqual([row['index'] for row in floor['rows']], list(range(1, 41)))
        for row in floor['rows']:
            with self.subTest(index=row['index']):
                self.assertNotIn('refused', row, row)
                self.assertEqual(row['detail'], 'input_unexposed_n15_floor', row)
        self.assertEqual(floor['rows'][19]['held'], 20)
        self.assertEqual(floor['rows'][20]['held'], 1, 'the first 20 copies expired after 24 hours')
        self.assertLessEqual(floor['peak'], 32)
        self.assertEqual(floor['count_cap'], '33:WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(floor['size_cap'], '3:WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(floor['remaining'], ['.lock'])

    def test_full_quota_refuses_at_preparation_and_names_the_holders(self):
        quota = self.probe()['quota']
        self.assertEqual(quota['refusal'], 'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT')
        self.assertEqual(quota['occupied'], sorted(quota['held']))
        self.assertEqual(len(quota['occupied']), 32)
        self.assertEqual(quota['approved_before_full'].get('detail'), 'verified_attachment_preview',
                         'an already approved preparation never meets the quota after approval')
        self.assertEqual(quota['in_draft'], 'WECHAT_ATTACHMENT_STILL_IN_DRAFT')
        self.assertEqual(quota['other_chat'], 'WECHAT_ATTACHMENT_CHAT_NOT_VISIBLE')
        self.assertEqual(quota['remaining'], ['.lock'])


if __name__ == '__main__':
    unittest.main()
