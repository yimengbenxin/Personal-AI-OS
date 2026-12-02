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
    def test_release_enables_and_requires_the_owner_meeting_assistant(self):
        cloud = ROOT / 'deploy/cloud'
        selection = json.loads((cloud / 'cloud.json').read_text())['capability_packages']
        contract = json.loads((cloud / 'release-contract.json').read_text())
        for packages in (selection['enabled'], selection['gateway'], contract['required_capability_packages']):
            self.assertIn('meeting-assistant', packages)

    def test_release_enables_and_requires_owner_mac_package(self):
        cloud = ROOT / 'deploy/cloud'
        config = json.loads((cloud / 'cloud.json').read_text())
        contract = json.loads((cloud / 'release-contract.json').read_text())
        for packages in (config['capability_packages']['enabled'], config['capability_packages']['gateway']):
            self.assertIn('desktop', packages)
            self.assertIn('owner-mac', packages)
        self.assertTrue(config['desktop']['enabled'])
        self.assertIn('owner-mac', contract['required_capability_packages'])
        release.validate_config(config, contract)

    def test_monitor_access_check_requires_unauthorized_response_for_each_write(self):
        probe = {'uid': 10002, 'caps': '0', 'docker_socket': False, 'internal_key': False,
                 'data_writable': False, 'snapshot': 200, 'denied': [401, 401, 401, 401, 401]}
        def run(*args, **kwargs):
            return SimpleNamespace(stdout=json.dumps(probe))
        self.assertTrue(release.release_checks.task_watchdog(run)['passed'])
        probe['denied'][2] = 404
        self.assertFalse(release.release_checks.task_watchdog(run)['passed'])

    def transition_fixture(self, root, contract):
        old, candidate = (root / 'releases' / name for name in ('old', 'candidate'))
        for path in (old, candidate): (path / '.release').mkdir(parents=True)
        (root / 'current').symlink_to(old)
        (old / '.release/accepted.json').write_text(json.dumps({'commit': 'a' * 40}))
        cloud = candidate / 'deploy/cloud'; cloud.mkdir(parents=True)
        (cloud / 'release-contract.json').write_text(json.dumps(contract))
        if contract.get('required_capability_packages'):
            build = cloud / '.build'; build.mkdir()
            packages = contract['required_capability_packages']
            (build / 'production.json').write_text(json.dumps({'session_folding': False, 'desktop': {'enabled': True},
                'capability_packages': {'enabled': packages, 'gateway': packages}}))
        images = {name: 'sha256:' + 'a' * 64 for name in ('gateway', 'hermes', 'workshop', 'watchdog')}
        (candidate / '.release/accepted.json').write_text(json.dumps({'commit': 'c' * 40, 'images': images}))
        host = release.Host({'root': str(root), 'stage': 'production', 'project': 'fixture', 'profiles': ['production']})
        host.state = root / 'state'; host.state.mkdir()
        definition = {'services': {'postgres': {'command': ['postgres', '-p', '5432'],
                                                 'environment': {'POSTGRES_USER': 'fixture', 'POSTGRES_DB': 'fixture'}}}}
        return host, old, candidate, definition

    def test_switch_refuses_missing_monitor_before_cut(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); host, old, candidate, definition = self.transition_fixture(root, {'task_watchdog': 'required'})
            with patch.object(host, 'definition', return_value=definition), \
                 patch.object(host, 'runner', return_value=lambda *a, **k: None), \
                 patch.object(release.release_build, 'image_id', side_effect=lambda value: value), \
                 patch.object(release.release_checks, 'drain', return_value={'passed': True}), \
                 patch.object(release, 'candidate_env'), patch.object(release, 'render'), \
                 patch.object(release, 'stop_writers') as stop:
                with (root / 'lock').open('a') as lock, self.assertRaisesRegex(RuntimeError, 'TASK_WATCHDOG_SERVICE_REQUIRED'):
                    release.switch(host, candidate, lock)
                stop.assert_not_called()
            self.assertEqual((root / 'current').resolve(), old)

    def test_switch_refuses_incomplete_packages_or_enabled_folding_before_cut(self):
        packages = ['messaging', 'phone', 'wechat-mac', 'owner-mac', 'ts-delivery', 'yimi']
        for config, code in (({'session_folding': True, 'desktop': {'enabled': True}, 'capability_packages': {'enabled': packages, 'gateway': packages}},
                              'N16_FOLDING_GATE_NOT_PASSED'),
                             ({'session_folding': False, 'desktop': {'enabled': True}, 'capability_packages': {'enabled': packages, 'gateway': packages[:-1]}},
                              'CAPABILITY_PACKAGE_SELECTION_REQUIRED'),
                             ({'session_folding': False, 'desktop': {'enabled': False}, 'capability_packages': {'enabled': packages, 'gateway': packages}},
                              'CAPABILITY_PACKAGE_SELECTION_REQUIRED')):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary); host, old, candidate, definition = self.transition_fixture(root, {'required_capability_packages': packages})
                build = candidate / 'deploy/cloud/.build'; build.mkdir(exist_ok=True)
                (build / 'production.json').write_text(json.dumps(config))
                with patch.object(host, 'definition', return_value=definition), \
                     patch.object(host, 'runner', return_value=lambda *a, **k: None), \
                     patch.object(release.release_build, 'image_id', side_effect=lambda value: value), \
                     patch.object(release.release_checks, 'drain', return_value={'passed': True}), \
                     patch.object(release, 'candidate_env'), patch.object(release, 'render'), \
                     patch.object(release, 'front', side_effect=RuntimeError('CUT_REACHED')), \
                     patch.object(release, 'stop_writers') as stop:
                    with (root / 'lock').open('a') as lock, self.assertRaisesRegex(ValueError, code):
                        release.switch(host, candidate, lock)
                    stop.assert_not_called()
                self.assertEqual((root / 'current').resolve(), old)

    def test_drain_refuses_a_phone_request_not_yet_claimed(self):
        with tempfile.TemporaryDirectory() as temporary:
            spool = Path(temporary) / 'errands'; spool.mkdir()
            request = spool / 'job-abcdef123456.request.json'; request.write_text('{}')
            def run(args, **kwargs):
                if args[0] == 'logs':
                    return SimpleNamespace(stdout='')
                if 'hermes' in args:
                    return SimpleNamespace(stdout=json.dumps({'active_api_runs': 0, 'active_delegations': 0}))
                return subprocess.run([sys.executable, '-c', args[-1]], capture_output=True, text=True, check=True)
            code = release.release_checks.ERRANDS.replace('/var/lib/paios/state/errands', str(spool))
            with patch.object(release.release_checks, 'ERRANDS', code), \
                 patch.object(release.release_checks, 'call_idle'), \
                 patch.object(release.release_checks, 'containers', return_value=[]):
                self.assertFalse(release.release_checks.drain(run)['passed'])
                request.unlink()
                self.assertTrue(release.release_checks.drain(run)['passed'])
                spool.rmdir()
                with self.assertRaises(subprocess.CalledProcessError):
                    release.release_checks.drain(run)

    def test_failed_writer_cut_does_not_restart_legacy_before_care_migration(self):
        contract = {
            'schema': 'paios.release-contract.v2', 'generation': 1,
            'boundaries': [{'id': 'care-v2', 'at': 1, 'why': 'Care schema requires reconciliation',
                            'blocks_direct_rollback': True, 'requires_source_commit': None}],
        }
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); host, old, candidate, definition = self.transition_fixture(root, contract)
            with patch.object(host, 'definition', return_value=definition), \
                 patch.object(host, 'runner', return_value=lambda *a, **k: None), \
                 patch.object(release.release_build, 'image_id', side_effect=lambda value: value), \
                 patch.object(release.release_checks, 'drain', return_value={'passed': True}), \
                 patch.object(release.release_compose, 'retire_watchdog', return_value={}), \
                 patch.object(release, 'candidate_env'), patch.object(release, 'render'), \
                 patch.object(release, 'front', return_value={'changed': False}), \
                 patch.object(release, 'stop_writers', side_effect=RuntimeError('cut failed')), \
                 patch.object(release, 'start') as start:
                with (root / 'lock').open('a') as lock, self.assertRaisesRegex(RuntimeError, 'cut failed'):
                    release.switch(host, candidate, lock)
                start.assert_not_called()
            self.assertEqual((root / 'current').resolve(), old)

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

    def test_release_render_keeps_folding_off_when_template_requests_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.fixture(root)
            config = root / 'deploy/cloud/cloud.json'
            value = json.loads(config.read_text()); value['session_folding'] = True
            config.write_text(json.dumps(value))
            self.assertIs(self.render(root)['session_folding'], False)
            staging = json.loads((root / 'deploy/cloud/.build/staging.json').read_text())
            self.assertIs(staging['session_folding'], False)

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
