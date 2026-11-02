"""Local release/config transition with the real storage writer; no Docker or network."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
from release_storage import hot_snapshot_budget, SNAPSHOT_AUTHORITY


class ReleaseStorageTests(unittest.TestCase):
    def test_prospective_snapshot_excludes_wal_and_counts_independent_hardlink_copies(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'hot'
            root.mkdir()
            (root / '.snapshots').mkdir()
            (root / 'segments').mkdir()
            segment = root / 'segments/sealed'; segment.write_bytes(b'x' * 100)
            os.link(segment, root / 'segments/alias')
            (root / 'records.sqlite').write_bytes(b'db')
            (root / 'records.sqlite-wal').write_bytes(b'wal')
            budget = hot_snapshot_budget({'storage_root': str(root),
                                          'archive_tiering': {'min_free_bytes': 1}})
            self.assertEqual(budget['hot_copy_bytes'], 8 * 4096 + 202)
            self.assertEqual(budget['hot_copy_inodes'], 7)
            self.assertEqual(budget['required_bytes'], 12884901888 + budget['hot_copy_bytes'])
            self.assertEqual(budget['filesystem']['device'], root.stat().st_dev)
            self.assertEqual(budget['passed'], budget['free_bytes'] >= budget['required_bytes'] and
                             budget['filesystem']['inodes_free'] >= budget['required_inodes'])

    def fixture(self, root):
        for name in ('prepare-build.py', 'staging_config.py', 'cloud.json', 'front.conf.in',
                     'paios-staging-snapshot.timer', 'paios_roaming_guard.js.in', 'release_storage.py'):
            target = root / 'deploy/cloud' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / 'deploy/cloud' / name, target)
        authority = root / SNAPSHOT_AUTHORITY
        authority.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / SNAPSHOT_AUTHORITY, authority)
        (root / '.release').mkdir()
        (root / '.release/env').write_text('PAIOS_PUBLIC_API_URL=https://fixture.invalid:9443\n'
                                         'PAIOS_LEGACY_PUBLIC_API_URLS=\n')
        config = root / 'deploy/cloud/cloud.json'
        value = json.loads(config.read_text())
        value.update(storage_layout='files', storage_root=str(root / 'hot'))
        config.write_text(json.dumps(value))
        services = {'hermes': {'depends_on': {'gateway': {}}}}
        host = SimpleNamespace(suffix='', stage='production', config={'profiles': []},
                               definition=lambda target: {'services': services})
        return host

    def render(self, root):
        environment = dict(os.environ)
        for line in (root / '.release/env').read_text().splitlines():
            key, value = line.split('=', 1)
            environment[key] = value
        subprocess.run([sys.executable, str(root / 'deploy/cloud/prepare-build.py'), '--config-only'],
                       env=environment, check=True, capture_output=True)
        return json.loads((root / 'deploy/cloud/.build/production.json').read_text())

    def writer(self, root, sequence):
        # Each launch is a fresh process: config selection, ACKed bytes, close and reopen are real.
        code = """
import {readFile,stat,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {PosixStorage} from STORAGE;
const c=JSON.parse(await readFile(CONFIG,'utf8'));
const s=new PosixStorage(c.storage_root,{layout:c.storage_layout,min_free_bytes:1,min_free_inodes:1});
await s.recoverPending();
for(let n=0;n<=SEQUENCE;n++){
 const b=Buffer.from('release storage '+n), k=createHash('sha256').update(b).digest('hex');
 if(n===SEQUENCE)await s.publish('objects',k,b);
 if(!Buffer.from(await s.read('objects',k)).equals(b))throw Error('read mismatch');
}
await s.close();
console.log(JSON.stringify({layout:c.storage_layout,folding:c.session_folding}));
""".replace('STORAGE', json.dumps(str(ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src/storage.ts')))
        code = code.replace('CONFIG', json.dumps(str(root / 'deploy/cloud/.build/production.json')))
        code = code.replace('SEQUENCE', str(sequence))
        return json.loads(subprocess.run(['node', '--input-type=module', '-e', code],
                          check=True, capture_output=True, text=True).stdout)

    def test_healthy_first_boot_persists_records_and_recreates_real_writer(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            host = self.fixture(root)
            self.assertEqual(self.render(root)['storage_layout'], 'files')
            launches, calls, events = [], [], []
            def run(args, **options):
                calls.append(args)
                if args[0] == 'up' and args[-1] == 'gateway':
                    launches.append(self.writer(root, len(launches)))
                    events.append('boot:' + launches[-1]['layout'])
                if args[0] == 'run' and 'python3' in args:
                    code = args[-1].replace('/etc/paios/cloud.json', str(root / 'deploy/cloud/.build/production.json'))
                    return subprocess.run([sys.executable, '-c', code], check=True, capture_output=True, text=True)
                return SimpleNamespace(stdout='')
            def health(*args, **kwargs):
                events.append('healthy')
                return {'gateway_health_seconds': 0}
            with patch.object(release.release_checks, 'wait_health', health), \
                 patch.object(release.release_checks, 'drain', return_value={'passed': True}), \
                 patch.object(release.release_checks, 'native_ready', return_value={'official_native_ready': True}), \
                 patch.object(release.release_checks, 'postcheck', return_value={'passed': True}):
                receipt = {}
                release.start(host, root, run, receipt)
            self.assertEqual([v['layout'] for v in launches], ['files', 'records'])
            self.assertEqual(events[:3], ['boot:files', 'healthy', 'boot:records'])
            self.assertTrue(all(v['folding'] is False for v in launches))
            self.assertTrue(any('--force-recreate' in args and args[-1] == 'gateway' for args in calls))
            self.assertEqual(self.render(root)['storage_layout'], 'records', 'supported render preserves activation')
            self.assertEqual(self.writer(root, 2)['layout'], 'records', 'reopen reads both previous writers')
            import sqlite3
            with sqlite3.connect(root / 'hot/session-records.sqlite') as db:
                self.assertGreater(db.execute('SELECT COUNT(*) FROM l5_names').fetchone()[0], 0)
            segments = list((root / 'hot/l5_segments').iterdir())
            self.assertGreater(sum(p.stat().st_size for p in segments), 0)

    def test_snapshot_budget_failure_never_persists_or_starts_records(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            host = self.fixture(root)
            self.render(root)
            calls = []
            def run(args, **options):
                calls.append(args)
                return SimpleNamespace(stdout=json.dumps({'passed': False, 'free_bytes': 1}))
            with patch.object(release.release_checks, 'wait_health', return_value={}), \
                 patch.object(release.release_checks, 'drain', return_value={'passed': True}), \
                 patch.object(release.release_checks, 'native_ready', return_value={'official_native_ready': True}), \
                 patch.object(release.release_checks, 'postcheck', return_value={'passed': True}):
                with self.assertRaisesRegex(RuntimeError, 'RECORDS_SNAPSHOT_CAPACITY_REQUIRED'):
                    release.start(host, root, run, {})
            self.assertNotIn('PAIOS_STORAGE_LAYOUT=', (root / '.release/env').read_text())
            self.assertFalse(any('--force-recreate' in args for args in calls))
            self.assertEqual(self.render(root)['storage_layout'], 'files')

    def test_failed_first_boot_does_not_persist_records(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            host = self.fixture(root)
            self.render(root)
            with patch.object(release.release_checks, 'wait_health', side_effect=RuntimeError('unhealthy')):
                with self.assertRaisesRegex(RuntimeError, 'unhealthy'):
                    release.start(host, root, lambda *args, **kwargs: SimpleNamespace(stdout=''), {})
            self.assertNotIn('PAIOS_STORAGE_LAYOUT=', (root / '.release/env').read_text())
            self.assertEqual(self.render(root)['storage_layout'], 'files')
