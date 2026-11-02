"""The three reviewed bootstrap smoke objects remain bound to their observed WebDAV ETags."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tests/hermes'))
from data_reset_dav_fixture import drive
from data_reset_cold import Cold
import data_reset


REVIEWED = {
    'l5-smoke-5b9b42bac9b84ef799eb2c73b5824fa6': '"B8C48F1C133772D0896D1F9B84D7A697E263CA07"',
    'l5-smoke-898fb28b0ba84e1395698182e2f6e741': '"3485BE3F989F6DA7AB8C19F15D88A83B1F2D5823"',
    'l5-smoke-99d3106d42df43a0832a37326e6d84d5': '"0F1F655DF098793A8E33F7C47F2E11520C03A40A"',
}


class ReviewedSmoke(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.password = self.root / 'password'
        self.password.write_text('synthetic')
        self.files = self.root / 'drive'; self.files.mkdir()
        for name in REVIEWED:
            (self.files / name).write_bytes(b'x' * 4096)

    def cold(self, url):
        return Cold({'url': url, 'username': 'pci', 'password_file': str(self.password)})

    def test_exact_names_and_etags_are_planned_and_only_the_requested_object_is_deleted(self):
        events = []
        with drive(self.files, events=events, etags=REVIEWED) as url:
            cold = self.cold(url)
            seal = {}
            rows = cold.inventory(seal=seal)
            self.assertEqual({row['path'] for row in rows}, set(REVIEWED))
            self.assertEqual({name: seal[name][0] for name in REVIEWED}, REVIEWED)
            target = next(iter(REVIEWED))
            with cold.read(target) as stream:
                self.assertEqual(len(stream.read()), 4096)
            cold.delete(target)
            self.assertFalse((self.files / target).exists())
            self.assertEqual(sum((self.files / name).exists() for name in REVIEWED), 2)
            self.assertEqual(events.count('DELETE'), 1)
            cold.delete(target)  # A resumed reset may encounter an already deleted object.
            self.assertEqual(events.count('DELETE'), 1)

    def test_changed_etag_is_refused_during_plan_and_immediately_before_delete(self):
        events, tags = [], dict(REVIEWED)
        target = next(iter(tags))
        with drive(self.files, events=events, etags=tags) as url:
            cold = self.cold(url)
            cold.inventory(seal={})
            tags[target] = '"synthetic-changed"'
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_LEGACY_ETAG_CHANGED$'):
                cold.inventory(seal={})
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_LEGACY_ETAG_CHANGED$'):
                cold.delete(target)
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_LEGACY_ETAG_CHANGED$'):
                with cold.read(target):
                    pass
            self.assertNotIn('DELETE', events)
            self.assertTrue(all((self.files / name).exists() for name in REVIEWED))

    def test_another_smoke_name_and_unverifiable_local_copy_are_refused(self):
        extra = 'l5-smoke-' + 'f' * 32
        (self.files / extra).write_bytes(b'x')
        with drive(self.files, etags=REVIEWED) as url:
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_UNKNOWN_OBJECT$'):
                self.cold(url).inventory(seal={})
        (self.files / extra).unlink()
        with self.assertRaisesRegex(ValueError, '^RESET_COLD_LEGACY_ETAG_REQUIRED$'):
            Cold({'directory': str(self.files)}).inventory()

    def test_unknown_quarantine_objects_are_refused_for_each_backend(self):
        name = '.rq102-quarantine-unreviewed'
        (self.files / name).write_bytes(b'x')
        with self.subTest(backend='webdav'), drive(self.files, etags=REVIEWED) as url:
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_UNKNOWN_OBJECT$'):
                self.cold(url).inventory(seal={})
        local = self.root / 'local-drive'; local.mkdir()
        (local / name).write_bytes(b'x')
        with self.subTest(backend='directory'):
            with self.assertRaisesRegex(ValueError, '^RESET_COLD_UNKNOWN_OBJECT$'):
                Cold({'directory': str(local)}).inventory()

    def test_product_plan_includes_all_three_under_owner_declined(self):
        roots = {role: str(self.root / role) for role in ('owner', 'hermes', 'errands', 'secrets')}
        for root in roots.values():
            Path(root).mkdir()
        state = self.root / 'state'; state.mkdir()
        (Path(roots['owner']) / 'old-history').write_text('synthetic')
        (Path(roots['hermes']) / 'config.yaml').write_text('synthetic')
        settings = {'id': 'RQ-102-N15', 'roots': roots, 'state_dir': str(state),
                    'capacity': {'reserve_bytes': 0, 'reserve_inodes': 0, 'margin_bytes': 2 * 1024**3},
                    'backup': {'mode': 'owner_declined', 'authorization': {
                        'quote': 'synthetic owner', 'at': 'synthetic time', 'source': 'synthetic record'}}}
        with drive(self.files, etags=REVIEWED) as url:
            plan = data_reset.plan(settings, cold=self.cold(url))
        self.assertEqual((plan['cold_objects'], plan['cold_bytes']), (3, 3 * 4096))
        self.assertEqual(plan['classes']['keep']['files'], 1)
        self.assertEqual(plan['classes']['clear']['files'], 1)


if __name__ == '__main__':
    unittest.main()
