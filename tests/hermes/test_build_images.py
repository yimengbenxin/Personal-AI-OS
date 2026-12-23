"""Release image regression: exact parents, changed dependencies and local build contexts."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('build_images', ROOT / 'deploy/cloud/build_images.py')
images = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(images)


class ImageBuildTests(unittest.TestCase):
    def test_parent_contract_rejects_dependency_drift_before_building(self):
        contract = json.loads((ROOT / 'deploy/cloud/build-parents.n15.json').read_text())
        # Public export rewrites package versions. Bind this fixture to the tested source's inputs.
        contract['inputs'] = {name: images.blob(name) for name in contract['inputs']}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'parents.json'
            path.write_text(json.dumps(contract))
            actual_output = images.output
            with patch.object(images, 'output', side_effect=lambda command: command[-1] if command[0] == 'docker' else actual_output(command)):
                self.assertEqual(images.parent_contract(path), contract)
            contract['inputs']['deploy/cloud/hermes.requirements.lock.txt'] = '0' * 40
            path.write_text(json.dumps(contract))
            with self.assertRaisesRegex(ValueError, 'BUILD_PARENT_INPUT_CHANGED'):
                images.parent_contract(path)

    def test_pinned_dockerfiles_are_the_ones_the_parents_were_validated_against(self):
        # The public export never rewrites Dockerfiles, so these pins must match this tree exactly.
        contract = json.loads((ROOT / 'deploy/cloud/build-parents.n15.json').read_text())
        stale = [name for name, pinned in contract['inputs'].items()
                 if name.startswith('deploy/cloud/Dockerfile.') and images.blob(name) != pinned]
        self.assertEqual(stale, [])
        self.assertIn('Dockerfile', json.dumps(contract['pin_review']))

    def test_parent_build_updates_native_and_changed_dependencies_for_both_consumers(self):
        contract_path = ROOT / 'deploy/cloud/build-parents.n15.json'
        contract = json.loads(contract_path.read_text())
        original_source = '2' * 40
        hermes_source = '1' * 40
        contract['source_commit'] = {role: hermes_source if role == 'hermes' else original_source for role in images.ROLES}
        actual_blobs = {name: images.blob(name) for name in [*contract['inputs'],
                        images.INTEGRATION + '/package-lock.json', images.INTEGRATION + '/package.json']}
        contract['inputs'] = {name: actual_blobs[name] for name in contract['inputs']}
        calls = []
        environment = {f'PAIOS_{role.upper()}_IMAGE': 'paios-' + role + ':fixture' for role in images.ROLES}
        environment['PAIOS_BUILD_COMMIT'] = 'a' * 40
        # The N15 parent's locked native tree holds 3 tracked paths the new locked tree lacks.
        parent_tree = ['gateway/run.py', 'tools/kept.py', 'gateway/platforms/old_reporting.py',
                       'tests/fixtures/old_contract.json', 'tools/old dispatch.py']
        new_tree = ['gateway/run.py', 'tools/kept.py', 'tools/new_thing.py']
        deleted_product = 'integrations/connectors/phone_executor/mac_android.py'
        deleted_from_hermes_parent = 'integrations/connectors/phone_executor/hermes_only.py'
        def tree_listing(command):
            if command[0] == 'git' and 'diff' in command:
                return (deleted_from_hermes_parent if command[-2] == hermes_source else deleted_product) + '\0'
            if command[0] == 'git' and 'show' in command:
                return (ROOT / command[-1].split(':', 1)[1]).read_text()
            if command[:2] == ['git', '-C']:
                return '\0'.join(new_tree) + '\0'
            if command[:2] == ['docker', 'run']:
                self.assertEqual(command[-7:], ['-C', '/opt/hermes', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'])
                self.assertIn(contract['images']['hermes'], command)
                return '\0'.join(parent_tree) + '\0'
            return command[-1]
        def build(builder, dockerfile, tag, contexts=(), **kwargs):
            calls.append((tag, dockerfile.read_text(), dict(contexts), kwargs))
            if 'hermes_native' in dict(contexts):
                native = Path(dict(contexts)['hermes_native'])
                self.assertFalse((native / '.dockerignore').exists())
                self.assertEqual((native / 'hermes/.git/HEAD').read_text(), 'locked-head\n')
                self.assertEqual((native / 'hermes/.dockerignore').read_text(), '.git\ntests\n')
            return dict(tag=tag, id='sha256:' + 'a' * 64, size_bytes=1, seconds=0)
        with tempfile.TemporaryDirectory() as directory:
            cloud = Path(directory)
            contract_path = cloud / 'parents.json'
            contract_path.write_text(json.dumps(contract))
            (cloud / '.build').mkdir()
            (cloud / '.build/hermes/.git').mkdir(parents=True)
            (cloud / '.build/hermes/.git/HEAD').write_text('locked-head\n')
            (cloud / '.build/hermes/.dockerignore').write_text('.git\ntests\n')
            for role in images.ROLES:
                (cloud / ('Dockerfile.' + role)).write_text((images.CLOUD / ('Dockerfile.' + role)).read_text())
            with patch.dict(os.environ, environment, clear=True), patch.object(images, 'CLOUD', cloud), \
                    patch.object(images, 'output', side_effect=tree_listing), \
                    patch.object(images, 'blob', side_effect=lambda name: actual_blobs[name]), \
                    patch.object(images, 'build', side_effect=build), \
                    patch.object(images, 'layout', side_effect=lambda image, path: 'oci-layout://' + str(path) + '@' + image), \
                    patch.object(images.subprocess, 'run'), \
                    patch('sys.argv', ['build_images.py', '--parents', str(contract_path), '--builder', 'warm-builder']):
                for revision in 'abc':
                    os.environ['PAIOS_BUILD_COMMIT'] = revision * 40
                    result = images.main()
                for role in images.ROLES[1:]:
                    os.environ.pop('PAIOS_' + role.upper() + '_IMAGE')
                gateway_only = images.main()
        self.assertEqual(set(result['images']), set(images.ROLES))
        self.assertEqual(result['parents'], contract['images'])
        self.assertEqual(set(gateway_only['images']), {'gateway'})
        by_role = {tag.split(':')[0].removeprefix('paios-'): (text, contexts, kwargs)
                   for tag, text, contexts, kwargs in calls}
        self.assertEqual(len(calls), 3 * len(images.ROLES) + 1)
        for tag, text, contexts, _ in calls:
            role = tag.split(':')[0].removeprefix('paios-')
            self.assertIn('@' + contract['images'][role], contexts['source_parent'])
            final = text.split('FROM source_parent\n', 1)[1]
            if role in ('gateway', 'hermes', 'workshop'):
                self.assertEqual(sum(line.startswith(('RUN ', 'COPY ', 'ADD ', 'WORKDIR ')) for line in final.splitlines()), 1)
        gateway, _, _ = by_role['gateway']
        self.assertIn('npm ci --omit=dev', gateway)
        self.assertIn('ENV NODE_ENV=production', gateway)
        self.assertTrue(gateway.endswith('USER paios\n'))
        hermes, contexts, kwargs = by_role['hermes']
        for dockerfile, deleted in ((gateway, deleted_product), (hermes, deleted_from_hermes_parent)):
            run = next(line for line in dockerfile.splitlines() if line.startswith('RUN --mount='))
            commands = shlex.split(run)[-1]
            self.assertIn('/opt/paios/' + deleted, commands)
            self.assertLess(commands.index('/opt/paios/' + deleted), commands.index('tar -C '))
        self.assertIn('COPY --from=hermes_native /hermes/ /opt/hermes/', hermes)
        self.assertIn('--check-running /opt/hermes', hermes)
        self.assertNotIn('native_remove', contract)
        commands = shlex.split(next(line for line in hermes.splitlines() if line.startswith('RUN --mount=')))[-1]
        for removed in ('gateway/platforms/old_reporting.py', 'tests/fixtures/old_contract.json', 'tools/old dispatch.py'):
            self.assertIn(shlex.quote('/opt/hermes/' + removed), commands)
            self.assertLess(commands.index(shlex.quote('/opt/hermes/' + removed)), commands.index('tar -C '))
        self.assertIn('hermes_native', contexts)
        self.assertEqual(kwargs['mirror'], '0')
        workshop, contexts, _ = by_role['workshop']
        self.assertIn('gateway_runtime', contexts)
        self.assertIn('/personal-aios-integration/node_modules', workshop)
        ws_commands = shlex.split(next(line for line in workshop.splitlines() if line.startswith('RUN --mount=')))[-1]
        self.assertIn('rm -rf -- /opt/paios-test-deps/phase0/gateway/node_modules', ws_commands)
        self.assertLess(ws_commands.index('rm -rf -- '), ws_commands.index('tar -C '))
        self.assertNotIn('apt-get', '\n'.join(text for _, text, _, _ in calls))

    def test_full_build_passes_proxy_args_and_pinned_local_context_to_buildx(self):
        commands = []
        def execute(command, **kwargs):
            commands.append(command)
        image = {'Id': 'sha256:' + 'b' * 64, 'Size': 123}
        with patch.object(images, 'run', side_effect=execute), \
                patch.object(images, 'output', return_value=json.dumps([image])):
            result = images.build('warm', Path('Dockerfile.hermes'), 'paios-hermes:fixture',
                                  [('paios-hermes-base:locked', 'oci-layout:///base@sha256:' + 'c' * 64)])
        command = commands[0]
        self.assertEqual(command[:4], ['docker', 'buildx', 'build', '--builder'])
        self.assertIn('--load', command)
        for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'):
            self.assertIn(key, command)
        self.assertIn('paios-hermes-base:locked=oci-layout:///base@sha256:' + 'c' * 64, command)
        self.assertEqual(result['id'], image['Id'])

    def test_materialized_release_resolves_commit_from_source_receipt_and_repo_from_release_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release_dir = root / 'releases/abcd1234'
            cloud = release_dir / 'deploy/cloud'
            (cloud / '.build/hermes').mkdir(parents=True)
            (release_dir / '.release').mkdir(parents=True)
            (release_dir / '.release/source.json').write_text(json.dumps({'commit': 'f' * 40}))
            (root / 'repo').mkdir()
            contract = json.loads((ROOT / 'deploy/cloud/build-parents.n15.json').read_text())
            contract['source_commit'] = '1' * 40
            contract_path = root / 'parents.json'
            contract_path.write_text(json.dumps(contract))
            for role in images.ROLES:
                (cloud / ('Dockerfile.' + role)).write_text((images.CLOUD / ('Dockerfile.' + role)).read_text())
            git_repos = []
            def fake_output(command):
                if command[0] == 'git' and '-C' in command:
                    git_repos.append(command[command.index('-C') + 1])
                if command[0] == 'git' and 'diff' in command:
                    return ''
                if command[0] == 'git' and 'show' in command:
                    return (ROOT / command[-1].split(':', 1)[1]).read_text()
                return ''
            env = {'PAIOS_WATCHDOG_IMAGE': 'paios-watchdog:fixture', 'PAIOS_RELEASE_ROOT': str(root)}
            with patch.dict(os.environ, env, clear=True), patch.object(images, 'ROOT', release_dir), \
                    patch.object(images, 'CLOUD', cloud), patch.object(images, 'parent_contract', return_value=contract), \
                    patch.object(images, 'ensure_builder'), \
                    patch.object(images, 'blob', side_effect=lambda n: contract['integration_package'] if n.endswith('/package.json') else contract['integration_lock']), \
                    patch.object(images, 'output', side_effect=fake_output), \
                    patch.object(images, 'layout', return_value='oci-layout:///x@sha256:' + 'a' * 64), \
                    patch.object(images, 'build', return_value={'tag': 'paios-watchdog:fixture', 'id': 'sha256:' + 'a' * 64, 'size_bytes': 1, 'seconds': 0}), \
                    patch('sys.argv', ['build_images.py', '--parents', str(contract_path)]):
                result = images.main()
            self.assertEqual(result['commit'], 'f' * 40)
            self.assertTrue(git_repos and all(r == str(root / 'repo') for r in git_repos), git_repos)

            # Changing integration package.json triggers refresh even when package-lock.json matches.
            built_gateway = []
            with patch.dict(os.environ, {'PAIOS_GATEWAY_IMAGE': 'paios-gateway:fixture', 'PAIOS_RELEASE_ROOT': str(root)}, clear=True), \
                    patch.object(images, 'ROOT', release_dir), patch.object(images, 'CLOUD', cloud), \
                    patch.object(images, 'parent_contract', return_value=contract), patch.object(images, 'ensure_builder'), \
                    patch.object(images, 'blob', side_effect=lambda n: 'changed' if n.endswith('/package.json') else contract['integration_lock']), \
                    patch.object(images, 'output', side_effect=fake_output), \
                    patch.object(images, 'layout', return_value='oci-layout:///x@sha256:' + 'a' * 64), \
                    patch.object(images, 'build', side_effect=lambda b, df, tag, *a, **k: (built_gateway.append(df.read_text()), {'tag': tag, 'id': 'sha256:' + 'a' * 64, 'size_bytes': 1, 'seconds': 0})[1]), \
                    patch('sys.argv', ['build_images.py', '--parents', str(contract_path)]):
                images.main()
            self.assertIn('npm ci --omit=dev', built_gateway[0])


if __name__ == '__main__':
    unittest.main()
