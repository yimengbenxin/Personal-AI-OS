# AI_NATIVE_SPEC
# role: infra
# responsibility: Restore encrypted production snapshots into the staging profile, qualify the restored stack, and retain accepted envelopes.
# invariants: Restricts rehearsal workspaces to tmpfs <= 4 GiB, preserves target staging model-settings authorities, and runs capability/watchdog checks.
# forbidden: Do not overwrite production volumes, leak staging secrets, or retain unverified snapshot envelopes.
# entry_usage: Imported by staging snapshot workflows and release staging qualification tests.
"""Restore and qualify the existing staging profile, then retain accepted envelopes."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from uuid import uuid4

from staging_snapshot_stack import Stack
from staging_snapshot_transfer import NAME, decrypt, retain
from staging_model_settings import load_projections, receipt as projection_receipt
from migrate import cloud_file_names
from release_checks import capabilities, task_watchdog
from release_migrations import release_contract, service_roles

TARGETS = ('owner-data', 'hermes-home', 'errands', 'postgres')
PRESERVED = ('model-settings-authority', 'model-settings-projections')


def stage_units(stack):
    """Return staging-only unit services declared in release-contract.json service_roles."""
    staging = {name: service for name, service in stack.definition['services'].items()
               if name.endswith('-staging') and 'staging' in service.get('profiles', [])
               and 'production' not in service['profiles']}
    return [name for name, role in service_roles(stack.release_root(), staging).items() if role.startswith('unit:')]


def rehearsal_volume(root, name):
    source = root / '..' / 'models' if name == 'models' else root / 'volumes' / name
    return {'type': 'none', 'o': 'bind', 'device': str(source)}


def rehearse(settings, settings_path, snapshot):
    root = Path(settings_path).resolve().parent
    filesystem = subprocess.run(['findmnt', '-n', '-o', 'FSTYPE', '--target', str(root)],
                                check=True, capture_output=True, text=True).stdout.strip()
    capacity = os.statvfs(root)
    if filesystem != 'tmpfs' or capacity.f_blocks * capacity.f_frsize > 4 * 1024 ** 3:
        raise ValueError('Rehearsal workspace must be on a tmpfs volume of at most 4 GiB')
    for key in ('compose', 'env_file', 'staging_secrets', 'identity_file', 'model_settings_projection',
                'model_settings_build_projection', 'evidence', 'archive_compose', 'parity_compose'):
        if settings.get(key) and not Path(settings[key]).resolve().is_relative_to(root):
            raise ValueError('Rehearsal path must be inside the task directory: ' + key)
    source = Path(snapshot)
    if not NAME.fullmatch(source.name) or source.is_symlink() or not source.resolve().is_relative_to(root):
        raise ValueError('Expected a complete snapshot-<UTC>.age envelope')
    command = list(settings['regression_command'])
    regression = Path(settings['compose']).resolve().parent / 'staging/regression.py'
    if Path(command[1]).resolve() != regression or not Path(command[command.index('--config') + 1]).resolve().is_relative_to(root):
        raise ValueError('Rehearsal requires the task-local staging regression')

    run = Path(tempfile.mkdtemp(prefix='n17-rehearsal-', dir=root))
    project = 'n17rehearsal' + uuid4().hex[:12]
    effective = run / 'settings.json'
    command[0], command[command.index('--settings') + 1] = sys.executable, str(effective)
    settings = {**settings, 'compose_project': project, 'disarm_watchdog': True, 'regression_command': command,
                'evidence': str(Path(settings['evidence']) / project),
                'isolation_compose': str(regression.parent / 'compose.isolated.yaml'),
                **{key: str(run / key) for key in ('scratch', 'incoming', 'accepted')}}
    for key in ('scratch', 'incoming', 'accepted'):
        Path(settings[key]).mkdir()
    effective.write_text(json.dumps(settings))
    copy = Path(settings['incoming']) / source.name
    previous_root = os.environ.get('PAIOS_REHEARSAL_ROOT')
    os.environ['PAIOS_REHEARSAL_ROOT'] = str(run)
    def interrupted(signum, frame):
        raise InterruptedError('Rehearsal interrupted')
    previous_signal = signal.signal(signal.SIGTERM, interrupted)
    stack, safe = None, False
    try:
        stack = Stack(settings, stage=True)
        definition = stack.definition
        for value in (*definition['volumes'].values(), *definition['networks'].values()):
            if value.get('external') or not value['name'].startswith(project + '_'):
                raise ValueError('Rehearsal resources must belong to the task project')
        result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{json .Config.Volumes}}', stack.image],
                                check=True, capture_output=True, text=True)
        used_volumes, stage_count, image_volumes = set(), 0, {stack.image: json.loads(result.stdout) or {}}
        expected_started = {*stage_units(stack), 'livekit-staging', 'postgres-staging', 'front-staging'}
        for name, service in definition['services'].items():
            if 'staging' not in service.get('profiles', []) and name != 'task-watchdog-token-staging':
                continue
            stage_count += 1
            if (not service.get('read_only') or service.get('logging', {}).get('driver') != 'none'
                    or int(service['shm_size']) != 16 * 1024 ** 2):
                raise ValueError('Rehearsal service must have a read-only root and no Docker log: ' + name)
            if set(service.get('tmpfs', [])) - {'/tmp:size=16m', '/run:size=16m,exec', '/var/cache/nginx:size=16m'}:
                raise ValueError('Rehearsal service tmpfs exceeds the write budget: ' + name)
            mode = service.get('network_mode')
            if service.get('ports') or (mode and mode != 'service:front-staging'
                                        and not (name == 'task-watchdog-token-staging' and mode == 'none')):
                raise ValueError('Rehearsal service is exposed: ' + name)
            for network in service.get('networks', {}):
                value = definition['networks'][network]
                if (not value.get('internal') or value.get('enable_ipv6')
                        or value.get('driver_opts', {}).get('com.docker.network.bridge.gateway_mode_ipv4') != 'isolated'):
                    raise ValueError('Rehearsal network is not isolated: ' + network)
            for mount in service.get('volumes', []):
                source_path = mount.get('source', '')
                if mount['type'] == 'volume':
                    used_volumes.add(source_path)
                    if source_path == 'models' and not mount.get('read_only'):
                        raise ValueError('Rehearsal model assets must be read-only')
                if mount['type'] == 'bind' and not Path(source_path).resolve().is_relative_to(root):
                    raise ValueError('Rehearsal bind is outside the task directory: ' + name)
            if name in expected_started:
                image = service['image']
                if image not in image_volumes:
                    result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{json .Config.Volumes}}', image],
                                            check=True, capture_output=True, text=True)
                    image_volumes[image] = json.loads(result.stdout) or {}
                targets = [mount['target'] for mount in service.get('volumes', [])]
                targets += [mount.split(':', 1)[0] for mount in service.get('tmpfs', [])]
                if any(not any(path == target or path.startswith(target.rstrip('/') + '/') for target in targets)
                       for path in image_volumes[image]):
                    raise ValueError('Rehearsal image declares an unbounded volume: ' + name)
        if image_volumes[stack.image]:
            raise ValueError('Rehearsal helper image declares an unbounded volume')
        if any(definition['volumes'][name].get('driver_opts') != rehearsal_volume(run, name) for name in used_volumes):
            raise ValueError('Rehearsal volumes must use the bounded workspace')
        free = os.statvfs('/mnt/h')
        maximum = 4 * 1024 ** 3 + (stage_count + 1) * 128 * 1024 ** 2
        if free.f_bavail * free.f_frsize < 60 * 1024 ** 3 + maximum:
            raise ValueError('Rehearsal needs its maximum write budget above the 60 GiB packaging reserve')
        if 'models' in used_volumes and any(not (root / 'models' / name).is_file()
                                            for name in cloud_file_names('${PAIOS_MODEL_ROOT}/')):
            raise ValueError('Rehearsal candidate model assets are incomplete')
        for name in used_volumes:
            if name == 'models':
                continue
            directory = run / 'volumes' / name
            directory.mkdir(parents=True, mode=0o777)
            directory.chmod(0o777)
        if 'model-settings-authority-staging' in used_volumes:
            authority = run / 'volumes/model-settings-authority-staging'
            shutil.copytree(root / 'model-authority', authority, dirs_exist_ok=True)
            for path in (authority, *authority.rglob('*')):
                os.chown(path, 10000, 10000)
        hermes = definition['services']['hermes-staging']['image']
        mounts = []
        for index, target in enumerate(image_volumes[hermes]):
            directory = run / 'seed' / str(index)
            directory.mkdir(parents=True)
            mounts.append((str(directory), target))
        with (run / 'ssh_config').open('wb') as output:
            stack.tools(['/etc/ssh/ssh_config'], run, mounts, image=hermes, entrypoint='/bin/cat', output=output)
        (run / 'ssh_config').chmod(0o644)
        safe = True
        print('Isolated rehearsal project: ' + project, flush=True)
        shutil.copyfile(source, copy)
        restore(settings, copy, False, rehearsal=True)
        repo = Path(__file__).resolve().parents[2]
        if Path(settings['compose']).resolve() != repo / 'deploy/cloud/compose.yaml':
            raise ValueError('REHEARSAL_SOURCE_MISMATCH')
        git = ['git', '-c', 'safe.directory=' + str(repo), '-C', str(repo)]
        commit = subprocess.run(git + ['rev-parse', '--verify', 'HEAD^{commit}'], check=True,
                                capture_output=True, text=True).stdout.strip()
        status = subprocess.run(git + ['status', '--porcelain', '--untracked-files=all'], check=True,
                                capture_output=True, text=True).stdout
        if status:
            raise ValueError('REHEARSAL_SOURCE_DIRTY')
        result = json.loads((Path(settings['evidence']) / (source.stem + '.json')).read_text())
        proof = {'schema': 'paios.release-capability-rehearsal.v1', 'candidate_commit': commit,
                 'candidate_images': {role: result['candidate_images'][role]
                                      for role in ('front', 'gateway', 'hermes', 'workshop')}, 'passed': True}
        (Path(settings['evidence']) / 'capability-rehearsal.json').write_text(json.dumps(proof, indent=2) + '\n')
    finally:
        try:
            if safe:
                stack.run(['down', '--volumes', '--remove-orphans'])
            shutil.rmtree(run)
        finally:
            signal.signal(signal.SIGTERM, previous_signal)
            if previous_root is None:
                os.environ.pop('PAIOS_REHEARSAL_ROOT', None)
            else:
                os.environ['PAIOS_REHEARSAL_ROOT'] = previous_root


def preflight(stack, settings):
    if settings.get('keep', 2) not in (1, 2):
        raise ValueError('Staging retention must keep one or two snapshots')
    services = stack.definition['services']
    secrets = Path(settings['staging_secrets']).resolve()
    production_secrets = {Path(m['source']).resolve() for service in services.values()
                          if 'production' in service.get('profiles', []) for m in service.get('volumes', [])
                          if m['target'].startswith('/run/secrets/')}
    checked = list(dict.fromkeys([*stage_units(stack), 'postgres-staging', 'front-staging', 'livekit-staging']))
    for service_name in checked:
        name = service_name.removesuffix('-staging')
        service = services[service_name]
        if 'staging' not in service.get('profiles', []) or 'production' in service['profiles']:
            raise ValueError('Restore services must belong only to the staging profile')
        if not re.search(r'(?:@sha256:|^sha256:)[a-f0-9]{64}$', service['image']):
            raise ValueError('Staging requires immutable candidate images: ' + name)
        for mount in service.get('volumes', []):
            if mount['target'].startswith('/run/secrets/'):
                source = Path(mount['source']).resolve()
                if not source.is_relative_to(secrets) or source in production_secrets:
                    raise ValueError('Staging must use separate staging_secrets mounts')
    for name in ('gateway', 'hermes'):
        if services[name + '-staging']['environment'].get('PAIOS_STAGE') != 'staging':
            raise ValueError('Existing staging effect isolation must be enabled')
    config = json.loads(Path(stack.config_mount()).read_text())
    resources = config['product_resources']
    if (not config['payment']['staging'] or not resources.get('staging_effect_sink_file')
            or any(key in resources for key in ('bark_device_file', 'bark_key_file', 'avatar_url', 'video_call', 'vidu_cleanup_key_file'))
            or config.get('archive_tiering')):
        raise ValueError('Use the existing staging renderer; external effects and production cold storage must be disabled')
    production = {v['name'] for key, v in stack.volumes.items() if not key.endswith('-staging')}
    stage_names = (*TARGETS, 'core-profile', *PRESERVED)
    stage = [stack.volume(name) for name in stage_names]
    if len(set(stage)) != len(stage) or production.intersection(stage):
        raise ValueError('Staging target names must be distinct from every production volume')
    for name in stage_names:
        volume = stack.volumes[name + '-staging']
        options = volume.get('driver_opts')
        if (volume['name'] == stack.volumes[name]['name'] or volume.get('external')
                or (options and not (settings.get('isolation_compose') and options == rehearsal_volume(
                    Path(os.environ['PAIOS_REHEARSAL_ROOT']), name + '-staging')))):
            raise ValueError('Restore requires separate local staging volumes')
    if not settings.get('regression_command'):
        raise ValueError('Configure the existing staging regression command before restore')
    return load_projections(settings.get('model_settings_projection'), settings.get('model_settings_build_projection'),
                            settings.get('model_settings_environment'), secrets)


def restore(settings, snapshot, replace, lock=None, inventory=None, smoke=False, rehearsal=False):
    snapshot = Path(snapshot)
    if not NAME.fullmatch(snapshot.name) or snapshot.is_symlink():
        raise ValueError('Expected a complete snapshot-<UTC>.age envelope')
    snapshot = snapshot.resolve()
    stack = Stack(settings, stage=True)
    projection = preflight(stack, settings)
    evidence = Path(settings['evidence']).resolve()
    evidence.mkdir(parents=True, exist_ok=True, mode=0o700)
    receipt = evidence / (snapshot.stem + '.json')
    with stack.maintenance(lock), tempfile.TemporaryDirectory(prefix='staging-restore-', dir=settings['scratch']) as temporary:
        work = Path(temporary)
        decrypt(snapshot, settings['identity_file'], work)
        manifest = json.loads((work / 'manifest.json').read_text())
        unfrozen = manifest['consistency'] == 'online-read-only-unfrozen'
        if (manifest['schema'] != 'paios.staging-snapshot.v1' or manifest['window_hours'] not in (0, 48)
                or (manifest['consistency'] != 'all-application-writers-stopped'
                    and not (unfrozen and manifest['window_hours'] == 0 and rehearsal))):
            raise ValueError('Unsupported cross-store snapshot contract')
        age = datetime.now(timezone.utc) - datetime.fromisoformat(manifest['as_of'].replace('Z', '+00:00'))
        if not 0 <= age.total_seconds() <= settings.get('max_snapshot_age_hours', 36) * 3600:
            raise ValueError('Snapshot is stale or from the future')
        profile = (work / 'data/core-profile').is_dir()
        if not profile and (unfrozen or not smoke):
            raise ValueError('The snapshot lacks the mounted core profile; capture it again')
        targets = (*TARGETS, 'core-profile') if profile else TARGETS
        # Window 0 carries no verified L5 window, including the unfrozen rehearsal stream.
        raw = manifest['window_hours'] == 48
        stack.tools(['python3', '/opt/paios/deploy/cloud/staging_snapshot_data.py', 'verify'], work)
        if raw:
            stack.l5(work, 'verify')
        if inventory is not None:
            shutil.copyfile(inventory, work / 'inventory.tar.gz')
            (work / 'current-inventory').mkdir()
            stack.tools(['python3', '/opt/paios/deploy/cloud/release_inventory.py', 'install',
                         '/work/inventory.tar.gz', '/work/current-inventory'], work)
        existing = []
        for name in targets:
            result = subprocess.run(['docker', 'volume', 'inspect', stack.volume(name)], capture_output=True)
            if result.returncode == 0:
                existing.append(name)
        if existing and not replace:
            raise ValueError('Target staging volumes exist; preserve rollback envelope, then use --replace-staging')
        running = stack.run(['ps', '--status', 'running', '--services'], capture_output=True, text=True).stdout.split()
        stage_services = sorted(name for name, service in stack.definition['services'].items()
                                if name.endswith('-staging') and 'staging' in service.get('profiles', [])
                                and 'production' not in service['profiles'])
        stack.run(['stop'] + stage_services)
        stack.run(['rm', '--force'] + stage_services)
        for name in existing:
            subprocess.run(['docker', 'volume', 'rm', stack.volume(name)], check=True)
        for name in targets:
            options = stack.volumes[name + '-staging'].get('driver_opts', {})
            command = ['docker', 'volume', 'create']
            for key, value in options.items():
                command += ['--opt', key + '=' + value]
            subprocess.run(command + [stack.volume(name)], check=True, stdout=subprocess.DEVNULL)
        mounts = [(stack.volume('hermes-home'), '/restore/home'), (stack.volume('owner-data'), '/restore/owner'),
                  (stack.volume('errands'), '/restore/owner/state/errands')]
        if profile:
            mounts.append((stack.volume('core-profile'), '/restore/profile'))
        try:
            stack.tools(['python3', '/opt/paios/deploy/cloud/staging_snapshot_data.py', 'install']
                        + (['--core-profile'] if profile else []), work, mounts)
            stack.run(['up', '-d', '--no-build', '--pull', 'never', '--wait', 'postgres-staging'])
            with (work / 'postgres.dump').open('rb') as stream:
                stack.pg('restore', stream)
            restored_rows = stack.counts()
            if not unfrozen and restored_rows != manifest['postgres_rows']:
                raise ValueError('Restored Postgres row counts differ from the common cut')
            actual = [(stack.volume('hermes-home'), '/work/data/hermes-home:ro'),
                      (stack.volume('owner-data'), '/work/data/owner-data:ro'),
                      (stack.volume('errands'), '/work/data/owner-data/state/errands:ro')]
            if profile:
                actual.append((stack.volume('core-profile'), '/work/data/core-profile:ro'))
            stack.tools(['python3', '/opt/paios/deploy/cloud/staging_snapshot_data.py', 'verify'], work, actual)
            if raw:
                stack.l5(work, 'verify', restored=actual)
            if inventory is not None:
                stack.tools(['python3', '/opt/paios/deploy/cloud/release_inventory.py', 'install',
                             '/work/inventory.tar.gz', '/restore/home'], work,
                            [(stack.volume('hermes-home'), '/restore/home')])
            (work / 'staging-projection.json').write_text(json.dumps(projection))
            (work / 'staging-projection.json').chmod(0o600)
            stack.tools(['python3', '/opt/paios/deploy/cloud/staging_model_settings.py',
                         '/work/staging-projection.json', '/restore/home', '/restore/projections'], work,
                        [(stack.volume('hermes-home'), '/restore/home'),
                         (stack.volume('model-settings-projections'), '/restore/projections')])
            units = stage_units(stack)
            image_names = list(dict.fromkeys([*(name.removesuffix('-staging') for name in units), 'postgres', 'front', 'livekit']))
            result = {**manifest, 'snapshot': snapshot.name, 'restored_postgres_rows': restored_rows,
                      'postgres_source_counts_verified': not unfrozen,
                      'core_profile_included': profile,
                      'stores_verified': True, 'regression_passed': False,
                      'model_settings': projection_receipt(projection),
                      'candidate_images': {name: stack.definition['services'][name + '-staging']['image']
                                           for name in image_names}}
            receipt.write_text(json.dumps(result, indent=2))
            start = [name for name in units if name != 'task-watchdog-staging'] + ['livekit-staging']
            if 'task-watchdog-staging' in units:
                try:
                    stack.run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', 'task-watchdog-token-staging'])
                except subprocess.CalledProcessError as error:
                    if not rehearsal:
                        raise
                    result['task_watchdog_token'] = {'passed': False, 'exit_code': error.returncode}
                start.append('task-watchdog-staging')
            if 'release-watchdog-staging' in running and not settings.get('disarm_watchdog'):
                start.append('release-watchdog-staging')
            try:
                stack.run(['up', '-d', '--no-build', '--pull', 'never', '--wait'] + start)
            except subprocess.CalledProcessError as error:
                if not rehearsal:
                    raise
                result['start'] = {'passed': False, 'exit_code': error.returncode}
            if 'task-watchdog-staging' in start:
                try:
                    result['task_watchdog'] = task_watchdog(stack.run, '-staging')
                except (subprocess.CalledProcessError, json.JSONDecodeError) as error:
                    if not rehearsal:
                        raise
                    result['task_watchdog'] = {'passed': False, 'error_type': type(error).__name__}
                if not result['task_watchdog']['passed'] and not rehearsal:
                    raise ValueError('TASK_WATCHDOG_CHECK_FAILED')
            if rehearsal:
                contract = release_contract(Path(__file__).resolve().parents[2])
                try:
                    result['capabilities'] = capabilities(stack.run, contract['required_capability_packages'], '-staging')
                except (subprocess.CalledProcessError, json.JSONDecodeError) as error:
                    result['capabilities'] = {'passed': False, 'error_type': type(error).__name__}
                receipt.write_text(json.dumps(result, indent=2))
            environment = {**os.environ, 'PAIOS_STAGE': 'staging', 'PAIOS_SNAPSHOT_RECEIPT': str(receipt),
                           'PAIOS_MODEL_SETTINGS_PROJECTION': str(Path(settings['model_settings_projection']).resolve()),
                           'PAIOS_MODEL_SETTINGS_BUILD_PROJECTION': str(Path(settings['model_settings_build_projection']).resolve())}
            subprocess.run(settings['regression_command'] + (['--smoke'] if smoke else []), check=True, env=environment)
            regression = json.loads(receipt.with_suffix('.regression.json').read_text())
            if not regression['smoke_passed' if smoke else 'passed']:
                raise ValueError('Staging regression did not pass')
            if rehearsal:
                if 'start' in result:
                    raise ValueError('REHEARSAL_START_FAILED')
                if 'task_watchdog_token' in result:
                    raise ValueError('TASK_WATCHDOG_TOKEN_FAILED')
                if not result.get('task_watchdog', {}).get('passed'):
                    raise ValueError('TASK_WATCHDOG_CHECK_FAILED')
                if not result['capabilities']['passed']:
                    raise ValueError('CAPABILITY_REGISTRATION_CHECK_FAILED')
            stack.tools(['node', '/opt/paios/deploy/cloud/staging_snapshot_visual.ts', 'ready',
                         '--dest', '/work/data/owner-data/central-storage/visual-memory'], work, actual)
            if smoke:
                result['smoke_passed'] = True
            elif rehearsal:
                result['rehearsal_regression_passed'] = True
            else:
                result['regression_passed'] = True
            receipt.write_text(json.dumps(result, indent=2))
        except BaseException:
            stack.run(['stop'] + stage_units(stack))
            raise
    if smoke:
        print('Restore smoke passed; full regression has not run; receipt: ' + str(receipt))
        return
    if rehearsal:
        print('Isolated rehearsal regression passed; receipt: ' + str(receipt))
        return
    accepted = Path(settings['accepted']).resolve()
    accepted.mkdir(parents=True, exist_ok=True, mode=0o700)
    destination = accepted / snapshot.name
    if destination != snapshot:
        shutil.move(str(snapshot), destination)
    retain(accepted, settings.get('keep', 2), others=[settings['incoming']])
    print('Restore drill and existing staging regression passed; receipt: ' + str(receipt))
