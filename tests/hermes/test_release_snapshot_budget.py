"""Capacity gates for the release snapshot projection."""
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release_storage
from release_storage import hot_snapshot_budget


def volume(*, bytes_available, inodes_available):
    return SimpleNamespace(f_bavail=bytes_available, f_frsize=4096,
                           f_favail=inodes_available, f_blocks=bytes_available + 10,
                           f_files=inodes_available + 10)


class ReleaseSnapshotBudgetTests(unittest.TestCase):
    def config(self, hot):
        return {'storage_root': str(hot),
                'archive_tiering': {'min_free_bytes': 1, 'min_free_inodes': 10}}

    def test_snapshot_projection_charges_sibling_resources_and_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            data = Path(temporary)
            hot = data / 'central-storage'
            hot.mkdir()
            (data / 'resources').mkdir()
            (data / 'state').mkdir()
            config = self.config(hot)
            before = hot_snapshot_budget(config)
            resource = b'resource payload' * 31
            state = b'state payload' * 47
            (data / 'resources/owner.json').write_bytes(resource)
            (data / 'state/errand.json').write_bytes(state)

            after = hot_snapshot_budget(config)

            self.assertGreaterEqual(after['hot_copy_bytes'] - before['hot_copy_bytes'],
                                    len(resource) + len(state))
            self.assertEqual(after['hot_copy_inodes'] - before['hot_copy_inodes'], 2)

    def test_inode_exhaustion_blocks_projection_even_with_ample_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            hot = Path(temporary) / 'central-storage'
            hot.mkdir()
            with patch.object(release_storage.os, 'statvfs',
                              return_value=volume(bytes_available=10**12, inodes_available=0)):
                budget = hot_snapshot_budget(self.config(hot))

            self.assertFalse(budget['passed'])
            self.assertGreater(budget['required_inodes'], budget['filesystem']['inodes_free'])

    def test_snapshot_filesystem_capacity_comes_from_existing_snapshots_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            hot = Path(temporary) / 'central-storage'
            snapshots = hot / '.snapshots'
            snapshots.mkdir(parents=True)
            def statvfs(path):
                if Path(path).resolve() == snapshots.resolve():
                    return volume(bytes_available=1, inodes_available=0)
                return volume(bytes_available=10**12, inodes_available=10**9)
            with patch.object(release_storage.os, 'statvfs', side_effect=statvfs):
                budget = hot_snapshot_budget(self.config(hot))

            self.assertEqual(budget['filesystem']['path'], str(snapshots.resolve()))
            self.assertFalse(budget['passed'])

    def test_configured_inode_reserve_is_preserved_after_projected_copy(self):
        with tempfile.TemporaryDirectory() as temporary:
            hot = Path(temporary) / 'central-storage'
            hot.mkdir()
            with patch.object(release_storage.os, 'statvfs',
                              return_value=volume(bytes_available=10**12, inodes_available=10)):
                budget = hot_snapshot_budget(self.config(hot))

            self.assertEqual(budget['required_inodes'],
                             budget['hot_copy_inodes'] + 10)
            self.assertFalse(budget['passed'])


if __name__ == '__main__':
    unittest.main()
