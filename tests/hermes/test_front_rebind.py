"""release.py front-rebind with real release files, env and front records; Docker/Compose is a synthetic boundary
shaped like a deployed stack (a front created from an old release, eight services in its network namespace)."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import watchdog_platform

CONFIG = '/etc/nginx/conf.d/default.conf'
GUARD = '/etc/paios-roaming/paios_roaming_guard.js'
FRONT_IMAGE = 'sha256:' + 'f' * 64
NAMESPACE = ('release-watchdog', 'task-watchdog', 'frpc', 'owner-mac-relay', 'owner-mac-visitor',
             'gateway', 'hermes', 'livekit')
STARTED_BY_START = ('gateway', 'hermes', 'livekit', 'task-watchdog', 'owner-mac-relay',
                    'owner-mac-visitor', 'frpc')


class Docker:
    """Containers keyed by ID; Compose recreation reads the release's stage env like interpolation does."""

    def __init__(self, stack):
        self.stack, self.containers, self.calls, self.serial = stack, {}, [], 0

    def add(self, service, running=True, network=None, mounts=(), image=None):
        self.serial += 1
        cid = f'{service}-{self.serial:04d}' + '0' * 52
        self.containers[cid] = {
            'Id': cid, 'Name': f'/paios-{service}-1', 'Image': image or 'sha256:' + format(self.serial, '064x'),
            'State': {'Running': running}, 'HostConfig': {'NetworkMode': network or 'paios_default'},
            'Config': {'Labels': {'com.docker.compose.project': 'paios', 'com.docker.compose.service': service,
                                  'com.docker.compose.oneoff': 'False'}}, 'Mounts': list(mounts)}
        return cid

    def by_service(self, service):
        return [c for c in self.containers.values() if c['Config']['Labels'].get('com.docker.compose.service') == service]

    def front(self):
        (row,) = self.by_service('front')
        return row

    def live_dir(self):
        value = release.env_value(release.read_env(self.stack.current / '.release/env'), 'PAIOS_FRONT_LIVE_DIR')
        return Path(value) if value else self.stack.current / 'deploy/cloud/.build'

    def front_mounts(self, directory):
        return [{'Type': 'bind', 'Source': str(self.stack.tls), 'Destination': '/etc/paios-tls'},
                {'Type': 'bind', 'Source': str(directory / 'paios_roaming_guard.js'), 'Destination': GUARD},
                {'Type': 'bind', 'Source': str(self.stack.attestation), 'Destination': '/run/secrets/nginx-attestation.conf'},
                {'Type': 'bind', 'Source': str(directory / 'front.conf'), 'Destination': CONFIG}]

    def definition(self):
        directory = self.live_dir()
        services = {'front': {'image': FRONT_IMAGE, 'volumes': [
            {'type': 'bind', 'source': str(self.stack.current_attestation), 'target': '/run/secrets/nginx-attestation.conf'},
            {'type': 'bind', 'source': str(directory / 'front.conf'), 'target': CONFIG},
            {'type': 'bind', 'source': str(directory / 'paios_roaming_guard.js'), 'target': GUARD},
            {'type': 'bind', 'source': str(self.stack.tls), 'target': '/etc/paios-tls'}]},
            'postgres': {'image': 'postgres'}, 'workshop': {}, 'workshop-link': {}}
        services.update({name: {'network_mode': 'service:front'} for name in NAMESPACE})
        return {'services': services}

    def run(self, command, **options):
        self.calls.append(list(command))
        if command[:2] == ['docker', 'ps']:
            if '-aq' in command:
                return SimpleNamespace(stdout=''.join(c + '\n' for c in self.containers))
            return SimpleNamespace(stdout=self.front()['Id'] + '\n')
        if command[:3] == ['docker', 'image', 'inspect']:
            return SimpleNamespace(stdout=self.stack.images.get(command[-1], command[-1]) + '\n')
        if command[:2] == ['docker', 'inspect']:
            return SimpleNamespace(stdout=json.dumps([self.containers[c] for c in command[2:]]))
        if command[:2] == ['docker', 'stop']:
            for cid in command[4:]:
                self.containers[cid]['State']['Running'] = False
            return SimpleNamespace(returncode=0)
        raise AssertionError(command)

    def compose(self, args, **options):
        self.calls.append(['compose', *args])
        if args[:2] == ['ps', '--status']:
            return SimpleNamespace(stdout=''.join(c['Config']['Labels']['com.docker.compose.service'] + '\n'
                                                  for c in self.containers.values() if c['State']['Running']))
        assert args[0] == 'up' and '--no-deps' in args, args
        services = [a for a in args[1:] if not a.startswith('-') and a != 'never']
        if '--force-recreate' in args:
            for service in services:
                if service == 'front':
                    assert not any(c['State']['Running'] for c in self.containers.values()
                                   if c['HostConfig']['NetworkMode'] == 'container:' + self.front()['Id']), \
                        'every namespace member stops before front is replaced'
                for old in self.by_service(service):
                    del self.containers[old['Id']]
                if service == 'front':
                    self.add('front', mounts=self.front_mounts(self.live_dir()), image=FRONT_IMAGE)
                else:
                    self.add(service, running=False, network='container:' + self.front()['Id'],
                             image=self.stack.service_images[service])
        else:
            for service in services:
                for row in self.by_service(service):
                    assert row['HostConfig']['NetworkMode'] in ('paios_default', 'container:' + self.front()['Id'])
                    row['State']['Running'] = True
        return SimpleNamespace(stdout='')


@pytest.fixture
def stack(tmp_path, monkeypatch):
    root = tmp_path / 'srv/paios'
    stack = SimpleNamespace(root=root, tls=root / 'tls', live=root / 'front-live')
    stack.current, stack.previous, stack.pinned = (root / 'releases' / name for name in ('07846c83', 'e7d0ea7b', '171093a5'))
    contract = json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']})
    for selected in (stack.current, stack.previous, stack.pinned):
        (selected / '.release').mkdir(parents=True)
        (selected / 'deploy/cloud/.build').mkdir(parents=True)
        (selected / 'deploy/cloud/release-contract.json').write_text(contract)
    for selected in (stack.current, stack.previous):
        (selected / '.release/env').write_text('PAIOS_PROJECT=paios\nPAIOS_TLS_DIR=' + str(stack.tls) + '\n')
    stack.tls.mkdir()
    for name in ('171093a5', 'b64a7b29'):
        (root / f'production-secrets-{name}').mkdir()
        (root / f'production-secrets-{name}/nginx-attestation.conf').write_bytes(b'proxy_set_header X-Attest fixture;\n')
    stack.attestation = root / 'production-secrets-171093a5/nginx-attestation.conf'
    stack.current_attestation = root / 'production-secrets-b64a7b29/nginx-attestation.conf'
    stack.before = (b'live front config\r\n\xff\x00\n', b'live guard\r\n\xfe\x00\n')
    for name, content in zip(('front.conf', 'paios_roaming_guard.js'), stack.before):
        path = stack.pinned / 'deploy/cloud/.build' / name
        path.write_bytes(content)
        path.chmod(0o644)
        # The current release's own render differs; a rebind must carry the live bytes, not re-render.
        (stack.current / 'deploy/cloud/.build' / name).write_bytes(b'rendered by 07846c83\n')
    watchdog_platform.point(root, 'current', stack.current)
    watchdog_platform.point(root, 'previous', stack.previous)
    stack.host = release.Host({'root': str(root), 'stage': 'production', 'project': 'paios',
                               'profiles': ['production', 'edge-forward'], 'reference_roots': []})
    stack.host.state = tmp_path / 'watchdog'
    stack.host.state.mkdir()
    stack.images = {FRONT_IMAGE: FRONT_IMAGE}
    docker = stack.docker = Docker(stack)
    front = docker.add('front', mounts=docker.front_mounts(stack.pinned / 'deploy/cloud/.build'), image=FRONT_IMAGE)
    stack.service_images = {}
    for service in NAMESPACE:
        cid = docker.add(service, network='container:' + front)
        stack.service_images[service] = docker.containers[cid]['Image']
    docker.add('postgres')
    docker.add('workshop')
    docker.add('cold-webdav', network='paios_cold')
    stack.nginx = []
    stack.fail = set()
    def nginx(container, *arguments):
        stack.nginx.append((container, arguments))
        if 'nginx' in stack.fail:
            stack.fail.discard('nginx')
            return 1
        return 0
    def start(host, selected, run, receipt, before_services=None):
        assert selected == stack.current
        if 'start' in stack.fail:
            stack.fail.discard('start')
            raise RuntimeError('NATIVE_NOT_READY')
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', *STARTED_BY_START])
    monkeypatch.setattr(release.subprocess, 'run', docker.run)
    monkeypatch.setattr(release, 'nginx', nginx)
    monkeypatch.setattr(release, 'start', start)
    monkeypatch.setattr(release.release_build, 'image_id', lambda ref: stack.images.get(ref, ref))
    monkeypatch.setattr(release.release_checks, 'drain', lambda *args, **kwargs: {'passed': 'drain' not in stack.fail})
    def postcheck(run, suffix='', expected=None, **options):
        rows = {c['Config']['Labels']['com.docker.compose.service']: c for c in docker.containers.values()}
        ok = all(rows[name]['State']['Running'] and rows[name]['Image'] == image for name, image in expected.items())
        return {'passed': ok, 'expected': sorted(expected)}
    monkeypatch.setattr(release.release_checks, 'postcheck', postcheck)
    monkeypatch.setattr(stack.host, 'runner', lambda selected: docker.compose)
    monkeypatch.setattr(stack.host, 'definition', lambda selected: docker.definition())
    return stack


def committed_record(stack, selected, attempt='07846c83-20261027T202435Z'):
    """A D-new record of a switch that changed the front: what rollback and the watchdog restore."""
    front = stack.docker.front()
    record = {'schema': watchdog_platform.FRONT_SCHEMA, 'attempt': attempt, 'candidate_release': str(selected.resolve()),
              'container': front['Id'], 'mount_sources': watchdog_platform.front_sources(front),
              'sha256': 'a' * 64, 'reviewed_sha256': 'a' * 64, 'changed': True, 'state': 'committed',
              'preimage': {CONFIG: base64.b64encode(b'preimage config\n').decode(), GUARD: base64.b64encode(b'preimage guard\n').decode()}}
    watchdog_platform.atomic_json(selected / '.release/front.json', record)
    return record


def live_bytes(stack):
    sources = watchdog_platform.front_sources(stack.docker.front())
    return tuple(Path(sources[key]).read_bytes() for key in (CONFIG, GUARD))


def test_rebind_moves_front_off_the_release_keeps_bytes_and_records_and_unpins_prune(stack, monkeypatch, capsys):
    record = committed_record(stack, stack.current)
    other = dict(committed_record(stack, stack.previous, 'e7d0ea7b-old'), container='retired-front')
    watchdog_platform.atomic_json(stack.previous / '.release/front.json', other)
    old_front = stack.docker.front()['Id']
    receipt = release.front_rebind(stack.host, str(stack.live))
    front = stack.docker.front()
    assert receipt['state'] == 'done' and receipt['container'] == front['Id'] != old_front
    targets = {CONFIG: str(stack.live.resolve() / 'front.conf'), GUARD: str(stack.live.resolve() / 'paios_roaming_guard.js')}
    assert watchdog_platform.front_sources(front) == targets
    assert live_bytes(stack) == stack.before, 'the live bytes move unchanged; nothing is re-rendered'
    for name, original in zip(('front.conf', 'paios_roaming_guard.js'), ('front.conf', 'paios_roaming_guard.js')):
        source, copy = (stack.pinned / 'deploy/cloud/.build' / original).stat(), (stack.live / name).stat()
        assert (copy.st_mode, copy.st_uid, copy.st_gid) == (source.st_mode, source.st_uid, source.st_gid)
    assert receipt['sha256'] == hashlib.sha256(stack.before[0] + b'\0' + stack.before[1] + b'\0').hexdigest()
    assert (front['Id'], '-t', '-q') == (stack.nginx[0][0], *stack.nginx[0][1])
    # Every namespace member was stopped first, then rebuilt into the new namespace and running on its image.
    for service in NAMESPACE:
        (row,) = stack.docker.by_service(service)
        assert row['HostConfig']['NetworkMode'] == 'container:' + front['Id'] and row['State']['Running']
        assert row['Image'] == stack.service_images[service]
    assert sorted(receipt['services']) == sorted(NAMESPACE)
    assert stack.docker.by_service('cold-webdav')[0]['HostConfig']['NetworkMode'] == 'paios_cold'
    # The variable is recorded where the next release inherits it and where a rollback lands.
    for selected in (stack.current, stack.previous):
        assert release.env_value(release.read_env(selected / '.release/env'), 'PAIOS_FRONT_LIVE_DIR') == str(stack.live.resolve())
    # Only the record bound to the replaced front moves; the stale one stays unrestorable as before.
    moved = json.loads((stack.current / '.release/front.json').read_text())
    assert receipt['rebound_records'] == [str(stack.current)]
    assert {k: v for k, v in moved.items() if k not in ('container', 'mount_sources')} == \
        {k: v for k, v in record.items() if k not in ('container', 'mount_sources')}
    assert (moved['container'], moved['mount_sources']) == (front['Id'], targets)
    assert json.loads((stack.previous / '.release/front.json').read_text()) == other
    # A later rollback/watchdog restore still writes the exact preimage into the live files, in place.
    inodes = [(stack.live / name).stat().st_ino for name in ('front.conf', 'paios_roaming_guard.js')]
    monkeypatch.setattr(watchdog_platform, 'engine', lambda path, payload=None: {'Id': front['Id'], 'Mounts': front['Mounts']}
                        if path.endswith('/json') and path.startswith('/containers/') else
                        ({'Id': '1'} if path.endswith('/exec') else ({'ExitCode': 0} if path.endswith('/json') else None)))
    assert watchdog_platform.restore_front(stack.current, record['attempt'])
    assert live_bytes(stack) == (b'preimage config\n', b'preimage guard\n')
    assert [(stack.live / name).stat().st_ino for name in ('front.conf', 'paios_roaming_guard.js')] == inodes
    # The old release is no longer in use: prune keeps current + previous only.
    monkeypatch.setattr(release.subprocess, 'run', lambda command, **options: stack.docker.run(command, **options)
                        if command[:3] != ['docker', 'image', 'rm'] else SimpleNamespace(returncode=0))
    release.cmd_prune(stack.host, SimpleNamespace(execute=True))
    assert sorted(p.name for p in stack.host.releases.iterdir()) == ['07846c83', 'e7d0ea7b']
    assert json.loads(capsys.readouterr().out)['remove'][0]['release'] == str(stack.pinned)
    assert json.loads(next((stack.current / '.release').glob('front-rebind-*.json')).read_text())['state'] == 'done'


@pytest.mark.parametrize('state', ['intent', 'installed'])
def test_rebind_refuses_an_unfinished_front_transaction_before_any_change(stack, state):
    record = committed_record(stack, stack.previous)
    watchdog_platform.atomic_json(stack.previous / '.release/front.json', {**record, 'state': state})
    env = (stack.current / '.release/env').read_bytes()
    with pytest.raises(ValueError, match='^FRONT_RECOVERY_REQUIRED$'):
        release.front_rebind(stack.host, str(stack.live))
    assert not stack.live.exists() and (stack.current / '.release/env').read_bytes() == env
    assert not any(call[0] == 'compose' or call[:2] == ['docker', 'stop'] for call in stack.docker.calls)


@pytest.mark.parametrize('failure', ['nginx', 'start'])
def test_failure_after_stop_recreates_front_on_its_previous_sources_and_restarts(stack, monkeypatch, failure):
    record = committed_record(stack, stack.current)
    old_sources = watchdog_platform.front_sources(stack.docker.front())
    stack.fail.add(failure)  # once: the reverted front is the configuration which already served
    with pytest.raises(RuntimeError, match='FRONT_CONFIG_INVALID' if failure == 'nginx' else 'NATIVE_NOT_READY'):
        release.front_rebind(stack.host, str(stack.live))
    receipt = json.loads(next((stack.current / '.release').glob('front-rebind-*.json')).read_text())
    front = stack.docker.front()
    assert receipt['state'] == 'reverted' and receipt['container'] == front['Id']
    assert watchdog_platform.front_sources(front) == old_sources
    assert live_bytes(stack) == stack.before
    assert release.env_value(release.read_env(stack.current / '.release/env'), 'PAIOS_FRONT_LIVE_DIR') == \
        str(stack.pinned / 'deploy/cloud/.build')
    assert release.env_value(release.read_env(stack.previous / '.release/env'), 'PAIOS_FRONT_LIVE_DIR') is None
    for service in NAMESPACE:
        (row,) = stack.docker.by_service(service)
        assert row['HostConfig']['NetworkMode'] == 'container:' + front['Id'] and row['State']['Running']
    moved = json.loads((stack.current / '.release/front.json').read_text())
    assert (moved['container'], moved['mount_sources']) == (front['Id'], old_sources)
    assert moved['preimage'] == record['preimage']
    assert receipt['restart']['postcheck']['passed']


@pytest.mark.parametrize('drift', ['image', 'attestation', 'undeclared', 'drain'])
def test_rebind_refuses_before_stopping_when_recreation_would_change_more_than_the_binding(stack, drift):
    if drift == 'image':
        stack.images[FRONT_IMAGE] = 'sha256:' + 'e' * 64
    elif drift == 'attestation':
        stack.current_attestation.write_bytes(b'rotated\n')
    elif drift == 'undeclared':
        stack.docker.add('manual-sidecar', network='container:' + stack.docker.front()['Id'])
    else:
        stack.fail.add('drain')
    env = (stack.current / '.release/env').read_bytes()
    front = stack.docker.front()['Id']
    with pytest.raises((ValueError, RuntimeError),
                       match={'image': 'FRONT_REBIND_IMAGE_CHANGED', 'attestation': 'FRONT_REBIND_MOUNT_DRIFT',
                              'undeclared': 'FRONT_REBIND_UNDECLARED_DEPENDENT', 'drain': 'DRAIN_FAILED'}[drift]):
        release.front_rebind(stack.host, str(stack.live))
    assert (stack.current / '.release/env').read_bytes() == env
    assert stack.docker.front()['Id'] == front and live_bytes(stack) == stack.before
    assert all(c['State']['Running'] for c in stack.docker.containers.values())
    assert not any(call[:2] == ['docker', 'stop'] or call[:2] == ['compose', 'up'] for call in stack.docker.calls)
    assert json.loads(next((stack.current / '.release').glob('front-rebind-*.json')).read_text())['state'] == 'refused'


def test_rebind_rejects_a_directory_inside_releases_and_is_idempotent(stack):
    with pytest.raises(ValueError, match='^FRONT_LIVE_DIR_INVALID$'):
        release.front_rebind(stack.host, str(stack.current / 'front-live'))
    release.front_rebind(stack.host, str(stack.live))
    front = stack.docker.front()['Id']
    calls = len(stack.docker.calls)
    assert release.front_rebind(stack.host, str(stack.live))['state'] == 'already_bound'
    assert stack.docker.front()['Id'] == front
    assert not any(call[0] == 'compose' for call in stack.docker.calls[calls:])


@pytest.mark.parametrize('died', ['after_stop', 'after_front'])
def test_rerun_after_process_death_finishes_on_the_live_binding_and_restarts(stack, died):
    """No exception handler runs when the process dies; the durable receipt lets a re-run finish the window."""
    record = committed_record(stack, stack.current)
    front = stack.docker.front()
    old = (front['Id'], watchdog_platform.front_sources(front))
    targets = {CONFIG: str(stack.live / 'front.conf'), GUARD: str(stack.live / 'paios_roaming_guard.js')}
    stack.live.mkdir()
    watchdog_platform.copy_front(old[1], targets)
    images = {**stack.service_images, 'front': FRONT_IMAGE}
    receipt = {'schema': 'paios.front-rebind.v1', 'attempt': 'dead', 'release': str(stack.current),
               'from': {'container': old[0], 'mount_sources': old[1]}, 'to': {'mount_sources': targets},
               'services': sorted(NAMESPACE), 'images': images, 'state': 'stopping'}
    stack.docker.run(['docker', 'stop', '-t', '120', *[c['Id'] for c in stack.docker.containers.values()
                                                    if c['HostConfig']['NetworkMode'] == 'container:' + old[0]]])
    with (stack.current / '.release/env').open('a') as stream:
        stream.write(f'PAIOS_FRONT_LIVE_DIR={stack.live}\n')
    if died == 'after_front':
        stack.docker.compose(['up', '-d', '--no-deps', '--force-recreate', 'front'])
        receipt['state'] = 'front_recreated'
    release.release_build.write(stack.current / '.release/front-rebind-dead.json', receipt)
    result = release.front_rebind(stack.host, str(stack.live))
    front = stack.docker.front()
    live = watchdog_platform.front_sources(front)
    assert result['state'] == ('done' if died == 'after_front' else 'reverted')
    assert live == (targets if died == 'after_front' else old[1]) and live_bytes(stack) == stack.before
    assert json.loads((stack.current / '.release/front-rebind-dead.json').read_text())['state'] == result['state']
    assert release.env_value(release.read_env(stack.current / '.release/env'), 'PAIOS_FRONT_LIVE_DIR') == str(Path(live[CONFIG]).parent)
    assert release.env_value(release.read_env(stack.previous / '.release/env'), 'PAIOS_FRONT_LIVE_DIR') == \
        (str(stack.live) if died == 'after_front' else None)
    moved = json.loads((stack.current / '.release/front.json').read_text())
    assert (moved['container'], moved['mount_sources']) == (front['Id'], live) and moved['preimage'] == record['preimage']
    for service in NAMESPACE:
        (row,) = stack.docker.by_service(service)
        assert row['HostConfig']['NetworkMode'] == 'container:' + front['Id'] and row['State']['Running']


def test_rerun_refuses_when_the_live_front_matches_neither_side_of_an_unfinished_rebind(stack):
    elsewhere = {CONFIG: '/srv/other/front.conf', GUARD: '/srv/other/paios_roaming_guard.js'}
    release.release_build.write(stack.current / '.release/front-rebind-dead.json', {
        'state': 'stopping', 'from': {'container': 'gone', 'mount_sources': elsewhere}, 'to': {'mount_sources': elsewhere}})
    with pytest.raises(ValueError, match='^FRONT_REBIND_RECOVERY_REQUIRED'):
        release.front_rebind(stack.host, str(stack.live))
    assert not any(call[0] == 'compose' and call[1] == 'up' for call in stack.docker.calls)


COMPOSE = shutil.which('docker')


def compose_config(tmp_path, extra=''):
    """Real Compose interpolation of the repository's compose.yaml with a production-shaped env."""
    cloud = tmp_path / 'deploy/cloud'
    shutil.copytree(ROOT / 'deploy/cloud', cloud, ignore=shutil.ignore_patterns('vendor', '.build', 'staging', 'licenses'))
    (cloud / '.build').mkdir()
    (cloud / '.build/production.public.env').write_text('PAIOS_WORKSHOP_DENY_HOSTS=fixture.invalid\n')
    env = tmp_path / 'env'
    variables = {name: str(tmp_path / 'secrets') for name in ('PAIOS_SECRETS_DIR', 'PAIOS_STAGING_SECRETS_DIR',
                                                               'PAIOS_TLS_DIR', 'PAIOS_COLD_CONFIG_DIR', 'PAIOS_STAGING_COLD_CONFIG_DIR')}
    variables.update({f'PAIOS_{role}_IMAGE': 'fixture:' + role.lower() for role in
                      ('GATEWAY', 'HERMES', 'WORKSHOP', 'FRONT', 'POSTGRES', 'LIVEKIT', 'WATCHDOG')})
    variables.update(PAIOS_PUBLIC_HOST='gateway.example.invalid', PAIOS_STAGING_MODEL_SETTINGS_ENVIRONMENT='staging',
                     PAIOS_STAGING_PUBLIC_API_URL='https://staging.example.invalid:19443',
                     PAIOS_STAGING_LIVEKIT_URL='wss://staging.example.invalid:19443')
    env.write_text(''.join(f'{k}={v}\n' for k, v in variables.items()) + extra)
    result = subprocess.run(['docker', 'compose', '-p', 'paios', '--env-file', str(env), '--env-file',
                             str(cloud / '.build/production.public.env'), '-f', str(cloud / 'compose.yaml'),
                             '--profile', 'production', '--profile', 'staging', '--profile', 'edge-forward',
                             'config', '--format', 'json'], capture_output=True, text=True,
                            env={k: v for k, v in os.environ.items() if not k.startswith('PAIOS_')})
    assert result.returncode == 0, result.stderr
    return cloud, json.loads(result.stdout)['services']


@pytest.mark.skipif(COMPOSE is None or subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode,
                    reason='needs the docker compose CLI (no daemon)')
@pytest.mark.parametrize('live', [None, '/srv/paios/front-live'])
def test_compose_renders_front_mounts_from_the_live_dir_or_the_release_build_by_default(tmp_path, live):
    cloud, services = compose_config(tmp_path, f'PAIOS_FRONT_LIVE_DIR={live}\n' if live else '')
    directory = live or str(cloud / '.build')
    for name, suffix in (('front', ''), ('front-staging', '-staging')):
        binds = {v['target']: v['source'] for v in services[name]['volumes'] if v['type'] == 'bind'}
        assert binds[CONFIG] == f'{directory}/front{suffix}.conf'
        assert binds[GUARD] == f'{directory}/paios_roaming_guard{suffix}.js'
        assert binds['/run/secrets/nginx-attestation.conf'] == str(tmp_path / 'secrets/nginx-attestation.conf')
    # The namespace members front-rebind must rebuild are exactly the ones production runs inside front.
    assert {n for n, s in services.items() if s.get('network_mode') == 'service:front'} == set(NAMESPACE)
    assert services['cold-webdav'].get('network_mode') is None
