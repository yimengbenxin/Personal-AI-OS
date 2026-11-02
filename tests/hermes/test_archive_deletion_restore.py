"""An old online archive cannot authorize its own historical deletion boundary."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('archive_deletion_migrate', ROOT / 'deploy/cloud/migrate.py')
migrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migrate)


class ArchiveDeletionRestoreTests(unittest.TestCase):
    def test_legacy_frozen_and_staging_restores_cannot_bypass_the_deletion_owner(self):
        with tempfile.TemporaryDirectory() as temporary:
            bundle = Path(temporary)
            for version in (1, 2, 3):
                for staging in (False, True):
                    with self.subTest(version=version, staging=staging):
                        (bundle / 'manifest.json').write_text(json.dumps({'format': version, 'consistency': 'frozen'}))
                        args = SimpleNamespace(bundle=bundle, staging=staging, secrets_dir=bundle)
                        with patch.object(migrate, 'load_projections', return_value={}), \
                             patch.object(migrate, 'run', side_effect=AssertionError('target mutation')):
                            with self.assertRaisesRegex(ValueError, 'unbound historical archive'):
                                migrate.restore(args)

    def test_missing_or_historical_authority_refuses_before_target_mutation(self):
        with tempfile.TemporaryDirectory() as temporary:
            bundle = Path(temporary) / 'bundle'
            bundle.mkdir()
            (bundle / 'manifest.json').write_text(json.dumps({
                'format': 4, 'consistency': 'online', 'excluded_owner_paths': migrate.ONLINE_PRIVATE_PATHS,
                'raw_archive_snapshot': {'schema': 'paios.archive.snapshot.v1', 'consumer_root': '/cut',
                                         'dependency_packs': []}}))
            for source in (None, bundle, bundle / 'old-log'):
                with self.subTest(source=source):
                    if source is not None:
                        source.mkdir(exist_ok=True)
                    args = SimpleNamespace(bundle=bundle, staging=False, deletions_from=source)
                    with patch.object(migrate, 'run', side_effect=AssertionError('target mutation')):
                        with self.assertRaisesRegex(ValueError, 'current owner deletion authority'):
                            migrate.restore(args)

    def test_real_owner_guard_refuses_empty_and_copied_authorities_before_target_creation(self):
        integration = ROOT / '01-product-half-finished/backend/services/personal-aios-integration'
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            bundle = root / 'bundle'
            bundle.mkdir()
            seed = """
import {promises as fs} from 'node:fs';
import {PosixStorage} from './src/storage.ts';
import {RawArchive} from './src/archive.ts';
const root=process.argv[1],disk=new PosixStorage(root+'/current',{layout:'records'}),archive=new RawArchive(disk,320000);
try{
 const event=await archive.archive({schema_version:'paios.event.v1',event_id:'erased-fixture',device_id:'glasses',device_type:'glasses',
  captured_at:new Date().toISOString(),source:{channel:'livekit'},media_type:'file',mime:'application/octet-stream',
  representation:'uploaded_original',payload:Buffer.from('synthetic original')},
  {principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'});
 const receipt=await archive.snapshot(true);
 await fs.cp(disk.root,root+'/stale',{recursive:true});
 await archive.delete(event.raw_ref,'owner');
 console.log(JSON.stringify(receipt));
}finally{await archive.close();await disk.close();}
"""
            receipt = json.loads(subprocess.run(['node', '--input-type=module', '-e', seed, str(root)],
                                cwd=integration, capture_output=True, text=True, check=True).stdout)
            (bundle / 'manifest.json').write_text(json.dumps({
                'format': 4, 'consistency': 'online', 'excluded_owner_paths': migrate.ONLINE_PRIVATE_PATHS,
                'raw_archive_snapshot': receipt, 'archives': migrate.ONLINE_ARCHIVES}))
            (root / 'empty').mkdir()
            definition = {'volumes': {name: {'name': 'fixture_' + name}
                          for name in ('postgres', 'hermes-home', 'owner-data', 'models')},
                          'services': {'gateway': {'image': 'fixture-candidate', 'volumes': []}}}
            popen = subprocess.Popen
            for name in ('empty', 'stale', 'current'):
                with self.subTest(authority=name):
                    children = []

                    def guard(command, **kwargs):
                        self.assertIn('--hold', command)
                        self.assertIn(f'type=bind,src={root / name},dst=/current-deletions,readonly', command)
                        child = popen(['node', str(integration / 'src/archive-deletion-authority.ts'),
                                       str(root / name), str(bundle / 'manifest.json'), '--hold'], **kwargs)
                        children.append(child)
                        return child

                    def compose(command, **kwargs):
                        if command[-1] == '--services':
                            return SimpleNamespace(stdout='')
                        self.assertEqual(command[-2:], ['--format', 'json'])
                        return SimpleNamespace(stdout=json.dumps(definition))

                    args = SimpleNamespace(bundle=bundle, staging=False, deletions_from=root / name)
                    with patch.object(migrate, 'compose_cloud', return_value=['fixture-compose']), \
                         patch.object(migrate, 'run', side_effect=compose), \
                         patch.object(migrate.subprocess, 'Popen', side_effect=guard), \
                         patch.object(migrate.subprocess, 'run', side_effect=AssertionError('target inspect reached')):
                        error = AssertionError if name == 'current' else ValueError
                        message = 'target inspect reached' if name == 'current' else 'current owner deletion authority'
                        with self.assertRaisesRegex(error, message):
                            migrate.restore(args)
                    self.assertEqual(len(children), 1)
                    self.assertIsNotNone(children[0].poll(), 'the owner guard exits on every path')
