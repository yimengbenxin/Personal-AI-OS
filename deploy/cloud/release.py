#!/usr/bin/env python3
# AI_NATIVE_SPEC
# role: core
# responsibility: Serve as the single release lifecycle CLI for candidate source prep, build, suites, staging, switch, ship, and rollback.
# invariants: Maintains atomic <root>/current and <root>/previous release pointers, durable switch intents, and shared release.lock mutual exclusion (exit 75 when busy).
# forbidden: Do not auto-switch operator candidates without explicit command, bypass release.lock on mutations, or violate rollback eligibility.
# entry_usage: Executed directly as deploy/cloud/release.py by operators, systemd units, and automated repair shipping workflows.
"""The one release entry point for people and for 依米: candidate source, build, suites, staging, switch, rollback.

Each host owns exactly one pair of pointers, `<root>/current` and `<root>/previous`, naming release directories under
`<root>/releases`. A release directory is the commit's own tree plus `.release/` (its stage env and receipts). Every
host-side consumer follows `current`: Compose, the snapshot units and settings and the watchdog. A persistent intent
binds the pointer pair and service startup; an interrupted switch completes forward or stops with a typed reason.

依米's own repairs ship automatically: the build host turns her patch into a staging-accepted candidate on
production's current commit and packages it (`requests`); production pulls, verifies and loads it and switches at
an idle moment with the watchdog armed, then tells the owner (`ship`). Her 「改回去」 is a rollback request that the
same `ship` run executes when the current release is still the latest switch. Operator candidates switch only by hand.

All mutating commands hold the stack's shared `release.lock` (the watchdog's lock): an operator command that finds it
held exits 75 (BUSY); the agent request runner queues behind it.
"""
import argparse
import base64
from contextlib import contextmanager, redirect_stdout
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import time
import uuid

# Build hosts share the receipt contract without loading the native provider package.
sys.path.append(str(Path(__file__).resolve().parents[2] / 'integrations/hermes/personal_aios'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_status import project_result
import release_build
import release_checks
import release_notice
import release_identity
import release_parity
import release_source
import release_images
import release_transfer
import release_migrations
import release_model_settings
import release_compose
import release_data_reset
from release_storage import SNAPSHOT_AUTHORITY
from release_compose import stop_writers
from release_watchdog import compose_files, release_files
from watchdog_platform import (FRONT_MOUNTS, FRONT_SCHEMA, atomic_json, commit_front, front_record, front_sources,
                               guard_front_attempt, install_front, point, restore_front, retire_newer_transport)
from watchdog_platform import copy_front, front_records, nginx, rebind_front_records
from watchdog_platform import PointerTransitionError, finish_pair, move_pair, pointer_intent, pointer_pair

BUSY = 75


def now():
    return datetime.now(timezone.utc)


class Host:
    def __init__(self, config):
        self.config = config
        self.root = Path(config['root'])
        self.releases = self.root / 'releases'
        self.stage = config['stage']
        self.suffix = '-staging' if self.stage == 'staging' else ''

    def release(self, name):
        path = self.root / name if name in ('current', 'previous') else self.releases / name
        return path.resolve(strict=True)

    def compose(self, release):
        return release_compose.command(release, self.config['project'], self.config['profiles'])

    def runner(self, release):
        prefix = self.compose(release)
        def run(args, **options):
            return subprocess.run(prefix + args, check=True, env=release_build.clean_env(), **options)
        return run

    def definition(self, release):
        return json.loads(self.runner(release)(['config', '--format', 'json'], capture_output=True, text=True).stdout)

    def model_source(self):
        definition = self.definition(self.release('current'))
        gateway = definition['services']['gateway' + self.suffix]
        mount = next(m for m in gateway['volumes'] if m['target'] == gateway['environment']['PAIOS_MODEL_ROOT'])
        return definition['volumes'][mount['source']]['name'] if mount['type'] == 'volume' else mount['source']

    def lock_path(self, *, read_only=False):
        if not hasattr(self, 'state'):
            watchdog = self.definition(self.release('current'))['services']['release-watchdog' + self.suffix]
            self.state = Path(next(m['source'] for m in watchdog['volumes'] if m['target'] == '/watchdog'))
            if not read_only:
                self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        return self.state / 'release.lock'

    @contextmanager
    def locked(self, wait=False, *, pointer_recovery=False, read_only=False):
        path = self.lock_path(read_only=True) if read_only else self.lock_path()
        with path.open('r' if read_only else 'a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
            except BlockingIOError:
                print(json.dumps({'failed': 'BUSY'} if read_only else {'event': 'release_busy', 'lock': str(path)}))
                raise SystemExit(BUSY)
            if not pointer_recovery and pointer_intent(self.root):
                raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
            yield lock

    def event(self, kind, **fields):
        line = json.dumps({'schema': 1, 'event': kind, 'at': time.time(), **fields}, sort_keys=True)
        with (self.lock_path().parent / 'events.jsonl').open('a') as stream:
            stream.write(line + '\n')
        print(line, flush=True)

    def flip(self, release, *, context=None, generation=None):
        """current -> release, previous -> what current was; returns the old pair for unflip."""
        pending = pointer_intent(self.root)
        old = pending['before'] if pending else pointer_pair(self.root)
        if pending or old[0] != str(Path(release).resolve()):
            move_pair(self.root, [release, old[0]], context=context or {'operation': 'pointers'}, generation=generation)
        return tuple(Path(path) if path else None for path in old)

    def unflip(self, old):
        move_pair(self.root, old, context={'operation': 'stage_restore'})

    def refresh_base(self):
        """The agent's repair base is production's current commit, as production last published it."""
        production = release_transfer.production_base(self.config)
        base = Path(self.config['requests']) / 'base.json'
        base.with_suffix('.tmp').write_text(json.dumps({'commit': production['commit'], 'release': production['release']}) + '\n')
        base.with_suffix('.tmp').chmod(0o644)
        base.with_suffix('.tmp').replace(base)

    def commit(self, release):
        return json.loads((Path(release) / '.release/source.json').read_text())['commit']

    def latest(self):
        """The last switch or rollback on this host (release.py and the watchdog share events.jsonl)."""
        path = self.lock_path().parent / 'events.jsonl'
        rows = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        return next((row for row in reversed(rows) if row['event'] in ('switch_passed', 'switch_kept', 'rollback_passed', 'rollback_started')), None)


def read_env(path):
    return [line for line in Path(path).read_text().splitlines()]


def write_env(path, lines, changes):
    kept = [line for line in lines if line.split('=', 1)[0] not in changes]
    Path(path).write_text('\n'.join(kept + [f'{k}={v}' for k, v in changes.items()]) + '\n')
    Path(path).chmod(0o600)


def env_value(lines, key):
    return next((line.split('=', 1)[1] for line in lines if line.startswith(key + '=')), None)


def parse_env(lines):
    result = {}
    for line in lines:
        if '=' in line and not line.lstrip().startswith('#'):
            key, value = line.split('=', 1)
            result[key] = value
    return result


def release_env(release):
    path = Path(release_files(release)['env_file'])
    return parse_env(read_env(path)) if path.is_file() else {}


def render(host, release):
    """Render the selected release's config with its own env, as every deployment and rollback requires."""
    guard_front_attempt(release)
    _, sources = live_front(host)
    build = release / 'deploy/cloud/.build'
    # An old release may still own the front container's mounts. Rendering it would bypass review and preimage capture.
    outputs = ('front.conf', 'front-staging.conf', 'paios_roaming_guard.js', 'paios_roaming_guard-staging.js')
    if any(str((build / name).resolve()) in sources.values()
           or ((build / name).exists() and any((build / name).samefile(source) for source in sources.values()))
           for name in outputs):
        raise ValueError('FRONT_RENDER_LIVE_BIND: use rollback for the release which owns the live front mounts')
    env = {**release_build.clean_env(), **parse_env(read_env(release_files(release)['env_file']))}
    subprocess.run([sys.executable, str(release / 'deploy/cloud/prepare-build.py'), '--config-only'], check=True, env=env,
                   cwd=release / 'deploy/cloud', capture_output=True)


# ---------------------------------------------------------------- service lifecycle (shared by switch/rollback)

def activate_records(host, release, run, receipt):
    """Persist the writer choice after reader-first health, then reload the same binary."""
    path = release / 'deploy/cloud/.build' / ('staging.json' if host.suffix else 'production.json')
    config = json.loads(path.read_text())
    # Historical releases without the layout contract keep their own lifecycle.
    if 'storage_layout' not in config or config['storage_layout'] == 'records':
        return
    if config['session_folding'] is not False:
        raise ValueError('RECORDS_ACTIVATION_REQUIRES_FOLDING_OFF')
    transition = receipt['storage_activation'] = {'from': 'files', 'to': 'records'}
    transition['drain'] = release_checks.drain(run, host.suffix)
    if not transition['drain']['passed']:
        raise RuntimeError('RECORDS_ACTIVATION_DRAIN_FAILED')
    run(['stop', '-t', '120', 'gateway' + host.suffix], capture_output=True)
    # The kit consumes this candidate-owned function before switch; recheck after the healthy first boot.
    authority = (release / SNAPSHOT_AUTHORITY).read_text()
    code = (release / 'deploy/cloud/release_storage.py').read_text() + "\nprint(json.dumps(hot_snapshot_budget(" \
        "json.loads(Path('/etc/paios/cloud.json').read_text()), " + repr(authority) + ")))\n"
    result = run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', 'gateway' + host.suffix,
                  'python3', '-c', code], capture_output=True, text=True)
    transition['snapshot_budget'] = json.loads(result.stdout)
    if not transition['snapshot_budget']['passed']:
        raise RuntimeError('RECORDS_SNAPSHOT_CAPACITY_REQUIRED')
    env = Path(release_files(release)['env_file'])
    write_env(env, read_env(env), {'PAIOS_STORAGE_LAYOUT': 'records'})
    config['storage_layout'] = 'records'
    atomic_json(path, config, mode=0o644)
    run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate',
         'gateway' + host.suffix], capture_output=True)
    transition.update(release_checks.wait_health(run, host.suffix))
    transition['native_ready'] = release_checks.native_ready(run, host.suffix)
    transition['core_postcheck'] = release_checks.postcheck(run, host.suffix, core_only=True)
    if not transition['native_ready']['official_native_ready'] or not transition['core_postcheck']['passed']:
        raise RuntimeError('RECORDS_ACTIVATION_POSTCHECK_FAILED')


def validate_config(config, contract, env=None):
    required = set(contract.get('required_capability_packages', [])) - release_migrations.conditional_off(contract, env or {})
    if (contract.get('required_capability_packages') or 'storage_layout' in config) and config.get('session_folding') is not False:
        raise ValueError('N16_FOLDING_GATE_NOT_PASSED')
    if required and (any(required - set(config['capability_packages'][field]) for field in ('enabled', 'gateway'))
                     or 'owner-mac' in required and config['desktop']['enabled'] is not True):
        raise ValueError('CAPABILITY_PACKAGE_SELECTION_REQUIRED')


def start(host, release, run, receipt, before_services=None, migrate=False):
    release_data_reset.guard_start(host)
    config = json.loads((release / 'deploy/cloud/.build' / ('staging.json' if host.suffix else 'production.json')).read_text())
    contract = release_migrations.release_contract(release)
    env = release_env(release)
    validate_config(config, contract, env)
    s, up = host.suffix, ['up', '-d', '--no-deps', '--no-build', '--pull', 'never']
    run(up + ['--wait', 'postgres' + s], capture_output=True)
    if migrate:
        # The candidate's ledgered migrator is the schema authority; its result is recorded, not re-derived here.
        release_migrations.recorded(run, ['run', '--rm', '--no-deps', '--pull', 'never', 'gateway' + s, 'node',
             '01-product-half-finished/backend/phase0/gateway/tools/mac-product-provision.ts',
             'migrate', '--config', '/etc/paios/cloud.json', '--root', '/var/lib/paios'], receipt, 'migration')
    else:
        receipt['migration'] = {'skipped': 'NOT_FORWARD_SWITCH'}
    if before_services:
        before_services()
    release_data_reset.guard_start(host)
    services = host.definition(release)['services']
    units = list(release_migrations.unit_roles(release, services, suffix=s))
    # The release's own Compose graph orders Gateway and Hermes: a Hermes that depends on Gateway (its model
    # settings authority) starts only after Gateway is healthy; an older Hermes-first release keeps its order.
    gateway_first = 'gateway' + s in services['hermes' + s].get('depends_on', {})
    if gateway_first:
        run(up + ['gateway' + s], capture_output=True)
        receipt.update(release_checks.wait_health(run, s))
    run(up + ['--wait', 'hermes' + s], capture_output=True)
    receipt['native_ready'] = release_checks.native_ready(run, s)
    if not receipt['native_ready']['official_native_ready']:
        raise RuntimeError('NATIVE_NOT_READY')
    run(up + ['--wait', 'livekit' + s], capture_output=True)
    if not gateway_first:
        run(up + ['gateway' + s], capture_output=True)
        receipt.update(release_checks.wait_health(run, s))
    if contract.get('required_capability_packages'):
        receipt['capabilities'] = release_checks.capabilities(run, contract, s, env)
        if not receipt['capabilities']['passed']:
            raise RuntimeError('CAPABILITY_REGISTRATION_CHECK_FAILED')
    receipt['core_postcheck'] = release_checks.postcheck(run, s, core_only=True)
    if not receipt['core_postcheck']['passed']:
        raise RuntimeError('CORE_POSTCHECK_FAILED')
    activate_records(host, release, run, receipt)
    started = {'gateway' + s, 'hermes' + s}
    if 'task-watchdog' + s in units:
        run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', 'task-watchdog-token' + s], capture_output=True)
        run(up + ['--force-recreate', 'task-watchdog' + s], capture_output=True)
        receipt['task_watchdog'] = release_checks.task_watchdog(run, s)
        if not receipt['task_watchdog']['passed']:
            raise RuntimeError('TASK_WATCHDOG_CHECK_FAILED')
        started.add('task-watchdog' + s)
    relay = [name for name in ('owner-mac-relay', 'owner-mac-visitor') if host.stage == 'production' and name in services]
    if relay:
        run(up + relay, capture_output=True)
    rest = [name for name in units if name not in started]
    if rest:
        run(up + ['--wait', *rest], capture_output=True)
    if 'edge-forward' in host.config['profiles']:
        run(up + ['frpc'], capture_output=True)


def live_front(host):
    name = 'front' + host.suffix
    containers = subprocess.run(['docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + host.config['project'],
                                 '--filter', 'label=com.docker.compose.service=' + name], check=True,
                                capture_output=True, text=True).stdout.split()
    if len(containers) != 1:
        raise ValueError('FRONT_CONTAINER_REQUIRED')
    inspection = json.loads(subprocess.run(['docker', 'inspect', containers[0]], check=True,
                                           capture_output=True, text=True).stdout)[0]
    return inspection['Id'], front_sources(inspection)


def front_files(host, directory):
    """The stage's two live front files in one directory, keyed by their container destinations."""
    names = ('front-staging.conf', 'paios_roaming_guard-staging.js') if host.suffix else ('front.conf', 'paios_roaming_guard.js')
    return {key: str(Path(directory) / name) for key, name in zip(FRONT_MOUNTS, names)}


def front(host, release, reviewed_sha, attempt=None):
    """Publish one durable intent and exact preimage before changing either file in the live front mounts."""
    guard_front_attempt(release)
    container, sources = live_front(host)
    rendered, guard = map(Path, front_files(host, release / 'deploy/cloud/.build').values())
    live_config, live_guard = (Path(sources[key]) for key in FRONT_MOUNTS)
    before, candidate = (live_config.read_bytes(), live_guard.read_bytes()), (rendered.read_bytes(), guard.read_bytes())
    changed = before != candidate
    digest = hashlib.sha256(candidate[0] + b'\0' + candidate[1]).hexdigest()
    if changed and reviewed_sha != digest:
        raise ValueError('FRONT_REVIEW_REQUIRED: the rendered front differs from the live one; review it and pass --front-sha ' + digest)
    record = {'schema': FRONT_SCHEMA, 'attempt': attempt or uuid.uuid4().hex, 'candidate_release': str(release.resolve(strict=True)),
              'container': container, 'mount_sources': sources, 'sha256': digest, 'reviewed_sha256': reviewed_sha,
              'preimage': {key: base64.b64encode(value).decode('ascii') for key, value in zip(FRONT_MOUNTS, before)},
              'changed': changed, 'state': 'intent' if changed else 'unchanged'}
    path = release / '.release/front.json'
    atomic_json(path, record)
    if changed:
        install_front(container, live_config, live_guard, *candidate)
        record['state'] = 'installed'
        atomic_json(path, record)
    return {key: record[key] for key in ('changed', 'sha256', 'container', 'attempt', 'state')}


def watchdog_record(host, lock, mode, release_id, candidate, previous):
    if not host.config.get('timing'):
        return None
    command = [sys.executable, str(candidate / 'deploy/cloud/watchdog-record.py'), '--mode', mode, '--lock-fd', str(lock.fileno()),
               '--state-dir', str(host.lock_path().parent), '--release-id', release_id, '--project', host.config['project'],
               '--profile', host.stage, '--root', str(host.root), '--candidate-release', str(candidate),
               '--previous-release', str(previous), '--timing', host.config['timing']]
    if owner := host.config.get('owner'):
        command += ['--principal-id', owner['principal_id'], '--device-id', owner['device_id']]
    for profile in host.config['profiles']:
        command += ['--compose-profile', profile]
    subprocess.run(command, check=True, pass_fds=(lock.fileno(),), env=release_build.clean_env(), cwd=candidate / 'deploy/cloud')
    return mode


# ---------------------------------------------------------------- commands

def cmd_adopt(host, args):
    """One-time: make an already-running release the host's current one, with the env it runs under."""
    release = Path(args.release).resolve(strict=True)
    if (host.root / 'current').exists():
        raise ValueError('This host already has a current release')
    state = release / '.release'
    state.mkdir(mode=0o700, exist_ok=True)
    write_env(state / 'env', read_env(args.env), {})
    if not (state / 'source.json').exists():
        release_build.write(state / 'source.json', {'schema': 'paios.release-source.v1', 'commit': args.commit, 'adopted_at': now().isoformat()})
    point(host.root, 'current', release)
    print(json.dumps({'current': str(release)}))


def cmd_source(host, args):
    if args.bundle:
        release_source.fetch(host.config['repo'], args.bundle)
    target, receipt = release_source.materialize(host.config['repo'], args.commit, host.releases, base=args.base)
    print(json.dumps({'release': str(target), **{k: receipt[k] for k in ('commit', 'tree', 'docker_inputs', 'build_inputs_equal')}}))


def image_roles(host, release):
    return tuple(host.config['image_roles']) if 'image_roles' in host.config else release_migrations.image_roles(release, host.suffix)


def candidate_env(host, release, images, copy_secrets=False, env_changes=None, secrets=None):
    """The candidate's stage env is the current one with its accepted immutable images (and optionally fresh secrets)."""
    current = host.release('current')
    lines = read_env(release_files(current)['env_file'])
    changes = {**(env_changes or {}), 'PAIOS_RELEASE_ROOT': str(host.root),
               **{release_migrations.image_variable(role): images[role] for role in image_roles(host, release)}}
    if copy_secrets:
        old = env_value(lines, 'PAIOS_SECRETS_DIR')
        new = str(host.root / f'production-secrets-{release.name}')
        if secrets is not None:
            for path in (new, new + '-capability'):
                if os.path.lexists(path):
                    raise ValueError('IMAGES_MODE_SECRET_DIRECTORY_EXISTS: ' + Path(path).name)
        subprocess.run(['cp', '-a', old, new], check=True)
        if secrets is not None:
            capability = Path(new + '-capability')
            subprocess.run(['cp', '-a', old + '-capability', capability], check=True)
            for name, content in secrets.items():
                try:
                    fd = os.open(capability / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                except FileExistsError:
                    raise ValueError('IMAGES_MODE_SECRET_EXISTS: ' + name) from None
                with os.fdopen(fd, 'wb') as stream:
                    os.fchown(fd, 10000, 10000)
                    stream.write(content)
        changes['PAIOS_SECRETS_DIR'] = new
        if (cold := env_value(lines, 'PAIOS_COLD_CONFIG_DIR')) and cold.startswith(old):
            changes['PAIOS_COLD_CONFIG_DIR'] = new + cold[len(old):]
    (release / '.release').mkdir(mode=0o700, exist_ok=True)
    write_env(release_files(release)['env_file'], lines, changes)


def cmd_build(host, args):
    with host.locked():
        result = release_build.build(host.config, host.release(args.release))
    print(json.dumps({k: result[k] for k in ('commit', 'images')}))


def cmd_suites(host, args):
    with host.locked():
        target = host.release(args.release)
        model_source = host.model_source()
        baseline = release_build.baseline(host.config, host.release('current'), target, model_source=model_source)
        result = release_build.suites(host.config, target, baseline, model_source=model_source)
    print(json.dumps({'passed': result['passed'], **{k: v['new_failures'] for k, v in result['suites'].items()}}))
    return 0 if result['passed'] else 1


def stage(host, release, snapshot, lock):
    """Run the existing snapshot restore + regression with the candidate as current; a failure keeps the old current."""
    import staging_snapshot_restore
    pending = pointer_intent(host.root)
    if pending and (pending['context']['operation'] != 'stage' or pending['after'][0] != str(release)):
        raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
    settings = json.loads(Path(host.config['snapshot_settings']).read_text())
    images = {role: image['id'] for role, image in json.loads((release / '.release/build.json').read_text())['images'].items()}
    candidate_env(host, release, images)
    old = None
    try:
        old = host.flip(release, context={'operation': 'stage'})
        host.event('staging_started', release=str(release))
        with Path(settings['lock']).open('a') as snapshot_lock:
            fcntl.flock(snapshot_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            snapshot = Path(snapshot) if snapshot else release_build.newest_snapshot(settings)
            staging_snapshot_restore.restore(settings, snapshot, True, lock=lock,
                                              inventory=getattr(host, 'parity_inventory', None))
        receipt = json.loads((Path(settings['evidence']) / (snapshot.stem + '.json')).read_text())
        atomic_json(release / '.release/snapshot.json', {**receipt, 'release_parity': True})
        accepted = release_build.accept(release, receipt)
        if pending := pointer_intent(host.root):
            finish_pair(host.root, pending['generation'])
    except BaseException as error:
        if old is not None and not isinstance(error, PointerTransitionError):
            if pending := pointer_intent(host.root):
                finish_pair(host.root, pending['generation'])
            host.unflip(old)
        host.event('staging_failed', release=str(release))
        raise
    host.event('staging_accepted', release=str(release), commit=accepted['commit'])
    return accepted


def cmd_stage(host, args):
    with host.locked(pointer_recovery=True) as lock:
        accepted = stage(host, host.release(args.release), args.snapshot, lock)
    print(json.dumps(accepted))


def cmd_accept(host, args):
    if host.config.get('snapshot_settings'):
        raise ValueError('ACCEPT_REQUIRES_STAGING')
    with host.locked():
        accepted = release_build.accept(host.release(args.release))
    print(json.dumps(accepted))


OWNER_HOLD_SCHEMA = 'paios.owner-no-auto-rollback.v1'
OWNER_HOLD_MAX_AGE = 24 * 3600


def owner_hold(path, commit):
    """The owner's explicit order to keep this one candidate even if it fails: a reviewed file, never a default.

    Self-ship never passes one, so 依米 cannot skip her own rollback. The file names the exact candidate commit and
    the time of the owner's words; only their digest enters the receipt."""
    raw = Path(path).read_bytes()
    value = json.loads(raw)
    if (not isinstance(value, dict) or set(value) != {'schema', 'commit', 'owner_words', 'authorized_at'}
            or value['schema'] != OWNER_HOLD_SCHEMA):
        raise ValueError('OWNER_HOLD_AUTHORIZATION_INVALID')
    if value['commit'] != commit:
        raise ValueError('OWNER_HOLD_COMMIT_MISMATCH')
    words = value['owner_words']
    if not isinstance(words, str) or not words.strip() or len(words) > 4000:
        raise ValueError('OWNER_HOLD_AUTHORIZATION_INVALID')
    try:
        at = datetime.fromisoformat(value['authorized_at'])
    except (TypeError, ValueError):
        raise ValueError('OWNER_HOLD_AUTHORIZATION_INVALID') from None
    if at.tzinfo is None:
        raise ValueError('OWNER_HOLD_AUTHORIZATION_INVALID')
    age = (now() - at).total_seconds()
    if not -300 <= age <= OWNER_HOLD_MAX_AGE:
        raise ValueError('OWNER_HOLD_AUTHORIZATION_STALE')
    return {'schema': OWNER_HOLD_SCHEMA, 'commit': commit, 'authorized_at': value['authorized_at'],
            'owner_words_sha256': hashlib.sha256(words.encode()).hexdigest(),
            'authorization_sha256': hashlib.sha256(raw).hexdigest()}


def switch(host, release, lock, front_sha=None, copy_secrets=False, owner_authorization=None,
           env_changes=None, secrets=None):
    # An unfinished history deletion owns the stopped stack; no switch may drain, render or start around it.
    release_data_reset.guard_start(host)
    accepted = json.loads((release / '.release/accepted.json').read_text())
    pending = pointer_intent(host.root)
    if pending:
        context = pending['context']
        if context['operation'] != 'switch' or pending['after'][0] != str(release):
            raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
        receipt = context['receipt']
        if receipt['commit'] != accepted['commit']:
            raise PointerTransitionError('RELEASE_POINTER_PAIR_CONFLICT')
        host.flip(release, context=context, generation=pending['generation'])
        try:
            finish_switch(host, release, lock, accepted, receipt)
        except Exception as error:
            raise PointerTransitionError('RELEASE_POINTER_SERVICES_UNRESOLVED') from error
        return record_switch(host, release, accepted, receipt)
    contract = release_migrations.release_contract(release)
    current = host.release('current')
    boundary = release_migrations.boundary_transition(current, release, release_migrations.accepted_commit(current))
    # Validated before anything changes: a refused authorization leaves services, pointers and front untouched.
    hold = owner_hold(owner_authorization, accepted['commit']) if owner_authorization else None
    for role in image_roles(host, release):
        if release_build.image_id(accepted['images'][role]) != accepted['images'][role]:
            raise ValueError('CANDIDATE_IMAGE_NOT_LOADED: ' + role)
    if current == release:
        raise PointerTransitionError('RELEASE_ALREADY_CURRENT')
    release_id = release.name + '-' + now().strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:12]
    receipt = {'schema': 'paios.release-switch.v1', 'release_id': release_id, 'candidate': str(release),
               'previous': str(current), 'commit': accepted['commit'], 'started_at': now().isoformat()}
    if hold:
        receipt['owner_no_auto_rollback'] = hold
    if boundary['rollback_blocked']:
        receipt['direct_rollback_blocked'] = True
    timeline = release_migrations.timeline_transition(host, current, release)
    if timeline and timeline['no_auto_rollback']:
        receipt['timeline_forward_only'] = timeline
    old_run = host.runner(current)
    receipt['drain'] = release_checks.drain(old_run, host.suffix)
    if not receipt['drain']['passed']:
        raise RuntimeError('DRAIN_FAILED: ' + json.dumps(receipt['drain']))
    candidate_env(host, release, accepted['images'], copy_secrets, env_changes, secrets)
    render(host, release)
    if contract.get('required_capability_packages'):
        config_path = release / 'deploy/cloud/.build' / ('staging.json' if host.suffix else 'production.json')
        validate_config(json.loads(config_path.read_text()), contract, release_env(release))
    if contract.get('task_watchdog') == 'required' and 'task-watchdog' + host.suffix not in host.definition(release)['services']:
        raise RuntimeError('TASK_WATCHDOG_SERVICE_REQUIRED')
    model_migration = release_model_settings.prepare(host, current, release, receipt)
    stopped = flipped = False
    retired_watchdog = None
    try:
        if hold or receipt.get('direct_rollback_blocked') or timeline and (timeline['upgrade'] or timeline['no_auto_rollback']):
            retired_watchdog = release_compose.retire_watchdog(host, old_run)
        receipt['front'] = front(host, release, front_sha, release_id)
        # Do not arm a watchdog when the previous release is an unsafe rollback target.
        receipt['watchdog'] = ('disabled_by_owner_hold' if hold else 'disabled_by_effects'
                               if receipt.get('direct_rollback_blocked') else 'disabled_by_forward_only'
                               if receipt.get('timeline_forward_only') else watchdog_record(
                                   host, lock, 'prepare', release_id, release, current))
        # Everything a rollback needs exists before any release container changes: the previous release dir, its env,
        # its rendered config and its still-loaded images. The dump is for human recovery; an image switch never
        # undoes a migration.
        pg = host.definition(current)['services']['postgres' + host.suffix]
        with (release / '.release/postgres-before.dump').open('wb') as dump:
            old_run(['exec', '-T', 'postgres' + host.suffix, 'pg_dump', '-p', pg['command'][pg['command'].index('-p') + 1],
                     '-U', pg['environment']['POSTGRES_USER'], '-d', pg['environment']['POSTGRES_DB'], '-Fc', '--no-owner', '--no-acl'],
                    stdout=dump)
        if model_migration:
            model_migration.verify_before_stop()
        stopped = True
        stop_writers(host, old_run)
        release_migrations.backup_timeline(host, current, release, timeline, receipt)
        if model_migration:
            model_migration()
        host.flip(release, context={'operation': 'switch', 'receipt': receipt}, generation=release_id)
        flipped = True
        host.event('switch_started', release_id=release_id, candidate=str(release), previous=str(current))
        finish_switch(host, release, lock, accepted, receipt)
    except BaseException as error:
        receipt['failure'] = type(error).__name__ + ': ' + str(error)[:500]
        host.event('switch_failed', release_id=release_id, reason=type(error).__name__)
        try:
            if isinstance(error, PointerTransitionError):
                receipt['pointer_recovery_required'] = str(error)
            elif flipped and (hold or receipt.get('timeline_forward_only') or receipt.get('direct_rollback_blocked')):
                # A held or irreversible switch retains the candidate for forward repair.
                # Its installed front is now the live front, so it is committed rather than left as an open attempt.
                receipt['immediate_rollback'] = {'skipped': 'OWNER_NO_AUTO_ROLLBACK' if hold else 'DIRECT_ROLLBACK_REQUIRES_RECONCILIATION'
                                                 if receipt.get('direct_rollback_blocked') else 'TIMELINE_FORWARD_ONLY'}
                if commit_front(release, release_id):
                    receipt['front']['state'] = 'committed'
                finish_pair(host.root, release_id)
                host.event('switch_kept', release_id=release_id, commit=accepted['commit'], candidate=str(release))
            elif flipped:
                finish_pair(host.root, release_id)
                rollback(host, release_id, receipt.setdefault('immediate_rollback', {}), release_id)
            else:
                record = front_record(release)
                receipt['front_restored'] = (restore_front(release, release_id)
                                             if record and record.get('attempt') == release_id else False)
                restart_safe = not (timeline and timeline['source_upgrades'] and not receipt.get('timeline_backup')) and not (
                    stopped and receipt.get('direct_rollback_blocked'))
                if timeline and timeline['source_upgrades']:
                    release_compose.retire_watchdog(host, old_run)
                if stopped and restart_safe:
                    start(host, current, old_run, receipt.setdefault('restart', {}))
                if retired_watchdog is not None and restart_safe and not (timeline and timeline['source_upgrades']):
                    release_compose.restore_watchdog(host, old_run, retired_watchdog)
        finally:
            release_build.write(release / f'.release/switch-{release_id}.json', receipt)
        raise
    finally:
        if model_migration:
            model_migration.cleanup()
    return record_switch(host, release, accepted, receipt)


def finish_switch(host, release, lock, accepted, receipt):
    """The same immutable candidate startup and gates serve the first attempt and forward recovery."""
    release_id = receipt['release_id']
    run = host.runner(release)
    start(host, release, run, receipt, migrate=True)
    services = host.definition(release)['services']
    retired = release_compose.retire_removed_units(host, Path(receipt['previous']), release, target_services=services)
    if retired:
        receipt['retired_units'] = retired
    expected = expected_images(accepted, release, services, host.suffix)
    receipt['postcheck'] = release_checks.postcheck(run, host.suffix, expected=expected,
                                                   edge_forward='edge-forward' in host.config['profiles'],
                                                   release=release, services=services)
    if not receipt['postcheck']['passed']:
        raise RuntimeError('POSTCHECK_FAILED')
    if (not receipt.get('owner_no_auto_rollback') and not receipt.get('timeline_forward_only')
            and not receipt.get('direct_rollback_blocked') and watchdog_record(
                host, lock, 'arm', release_id, release, Path(receipt['previous']))):
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'release-watchdog' + host.suffix], capture_output=True)
        receipt['watchdog'] = 'armed'
    if commit_front(release, release_id):
        receipt['front']['state'] = 'committed'
    finish_pair(host.root, release_id)


def record_switch(host, release, accepted, receipt):
    release_id = receipt['release_id']
    receipt['finished_at'] = now().isoformat()
    # Quarantined historical model-settings objects never block the switch; the owner gets the safe diff.
    quarantined = (receipt.get('model_settings_migration') or {}).get('integrity')
    if quarantined:
        notice(host, 'model-settings-quarantine', release_id, release_model_settings.quarantine_text(quarantined),
               objects=quarantined)
    # A re-upgrade replaces what he saved in N16 with what N15 ran, or leaves it out; he is told, never silently.
    readopted = (receipt.get('model_settings_migration') or {}).get('differences')
    if readopted:
        notice(host, 'model-settings-migration-differences', release_id, release_model_settings.readopt_text(readopted),
               differences=readopted)
    release_build.write(release / f'.release/switch-{release_id}.json', receipt)
    host.event('switch_passed', release_id=release_id, commit=accepted['commit'], candidate=str(release))
    return receipt


def expected_images(accepted, release, services, suffix=None):
    images = accepted['images']
    return {service: images[role] for service, role in release_migrations.unit_roles(release, services, suffix=suffix).items()}


def rollback(host, reason, receipt=None, front_attempt=None, model_differences_ok=None):
    """Swap current and previous, then start the previous release with its own env, config and images.

    Model differences never block an automatic or emergency rollback; they are recorded and sent to the owner.
    A manual non-emergency rollback first shows them and needs the owner's OK (their digest)."""
    pending = pointer_intent(host.root)
    if pending:
        op = (pending.get('context') or {}).get('operation')
        after = pending.get('after') or []
        if op not in ('watchdog', 'rollback') or len(after) != 2 or not after[0] or not after[1]:
            raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
        target = Path(after[0]).resolve(strict=True)
        failed = Path(after[1]).resolve(strict=True)
        move_context, move_generation = pending['context'], pending['generation']
        already_swapped = (host.root / 'current').is_symlink() and (host.root / 'current').resolve(strict=True) == target
    else:
        failed, target = host.release('current'), host.release('previous')
        move_context, move_generation, already_swapped = {'operation': 'rollback', 'reason': reason}, None, False
    release_migrations.boundary_transition(failed, target, release_migrations.accepted_commit(failed))
    front_record(failed, front_attempt)
    receipt = {} if receipt is None else receipt
    receipt.update({'from': str(failed), 'to': str(target)})
    release_data_reset.guard_start(host)
    release_compose.check_rollback_images(target, host.definition(target)['services'], suffix=host.suffix)
    timeline = release_migrations.timeline_transition(host, failed, target)
    differences = release_model_settings.check_rollback(host, failed, target, receipt)
    if differences and reason == 'manual' and model_differences_ok != release_model_settings.differences_digest(differences):
        raise RuntimeError('MODEL_SETTINGS_ROLLBACK_OWNER_OK_REQUIRED: ' + json.dumps(
            {'differences': differences, 'digest': release_model_settings.differences_digest(differences)}, ensure_ascii=False))
    if not already_swapped:
        retired_watchdog = release_compose.retire_watchdog(host, host.runner(failed)) if timeline and timeline['upgrade'] else None
        # The newer image understands its L3 facts. Project before moving pointers or starting any older writer.
        try:
            stop_writers(host, host.runner(failed))
            release_migrations.backup_timeline(host, failed, target, timeline, receipt)
            release_migrations.project_rollback(host, failed, target, receipt)
        except BaseException:
            try:
                if timeline and timeline['source_upgrades']:
                    release_compose.retire_watchdog(host, host.runner(failed))
                if not (timeline and timeline['source_upgrades'] and not receipt.get('timeline_backup')):
                    start(host, failed, host.runner(failed), receipt.setdefault('restart', {}))
                    if retired_watchdog is not None and not (timeline and timeline['source_upgrades']):
                        release_compose.restore_watchdog(host, host.runner(failed), retired_watchdog)
            finally:
                release_build.write(failed / '.release/rollback-failed.json', receipt)
            raise
    restored_front = restore_front(failed, front_attempt) if front_attempt is not None else restore_front(failed)
    pair = move_pair(host.root, [target, failed], context=move_context, generation=move_generation)
    # The previous release keeps the config it was rendered with; re-rendering could rewrite a live front mount.
    receipt['front_restored'] = restored_front
    retired = release_compose.retire_removed_units(host, failed, target)
    if retired:
        receipt['retired_units'] = retired
    receipt['transport_retired'] = retire_newer_transport(host.runner(target), target, failed, ['hermes' + host.suffix])
    start(host, target, host.runner(target), receipt)
    finish_pair(host.root, pair['generation'])
    host.event('rollback_passed', reason=reason, **{k: receipt[k] for k in ('from', 'to')})
    release_build.write(failed / '.release/rollback.json', receipt)
    if differences:
        notice(host, 'rollback-model-differences', failed.name, release_model_settings.owner_text(differences),
               differences=differences)
    return receipt


def cmd_switch(host, args):
    # Both flags or neither: the hold is explicit at the command line and authorized by a reviewed owner file.
    if bool(getattr(args, 'no_auto_rollback', False)) != bool(getattr(args, 'owner_authorization', None)):
        raise ValueError('OWNER_HOLD_REQUIRES_NO_AUTO_ROLLBACK_AND_OWNER_AUTHORIZATION')
    with host.locked(pointer_recovery=True) as lock:
        release = host.release(args.release)
        if args.accepted:
            shutil.copyfile(args.accepted, release / '.release/accepted.json')
        receipt = switch(host, release, lock, args.front_sha, args.copy_secrets,
                         owner_authorization=getattr(args, 'owner_authorization', None))
    print(json.dumps({k: receipt[k] for k in ('release_id', 'commit', 'watchdog')}))


def images_secrets(names, stream):
    """Return capability-secret bytes by basename from a regular-file-only tar, or refuse the entire input."""
    if len(set(names)) != len(names) or any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', n) for n in names):
        raise ValueError('IMAGES_MODE_SECRET_MISMATCH')
    contents = {}
    if names:
        try:
            with tarfile.open(fileobj=stream, mode='r|') as archive:
                for entry in archive:
                    if not entry.isfile() or entry.name not in names or entry.name in contents or not entry.size:
                        raise ValueError('IMAGES_MODE_SECRET_MISMATCH')
                    contents[entry.name] = archive.extractfile(entry).read()
        except (tarfile.TarError, EOFError):
            raise ValueError('IMAGES_MODE_SECRET_MISMATCH') from None
    if contents.keys() != set(names):
        raise ValueError('IMAGES_MODE_SECRET_MISMATCH')
    return contents


def cmd_images(host, args):
    """Validate a PC1-rehearsed bundle and hand its accepted release to the normal pointer transaction."""
    try:
        if not args.image:
            raise ValueError('IMAGES_MODE_NO_IMAGE')
        if not re.fullmatch(r'[0-9a-f]{40}', args.commit):
            raise ValueError('IMAGES_MODE_INVALID_COMMIT')
        roles = image_roles(host, host.release('current'))
        keys = {role: release_migrations.image_variable(role) for role in roles}
        changed, env = {}, {}
        for entry in args.image:
            role, sep, image = entry.partition('=')
            if not sep or role not in keys or role in changed or not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
                raise ValueError('IMAGES_MODE_INVALID_IMAGE')
            changed[role] = image
        for entry in args.env:
            name, sep, value = entry.partition('=')
            if (not sep or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name) or name in env
                    or name in {*keys.values(), 'PAIOS_SECRETS_DIR', 'PAIOS_COLD_CONFIG_DIR'}
                    or any(c in value for c in '\r\n\0')):
                raise ValueError('IMAGES_MODE_INVALID_ENV')
            env[name] = value
        secrets = images_secrets(args.secret, sys.stdin.buffer) if args.secret else None
        with host.locked(read_only=True) as lock:
            current = host.release('current')
            base = host.commit(current)
            target = host.releases / args.commit[:8]
            if target.resolve() == current:
                raise PointerTransitionError('RELEASE_ALREADY_CURRENT')
            lines = read_env(release_files(current)['env_file'])
            inherited = sorted(set(roles) - changed.keys())
            images = {**{role: env_value(lines, keys[role]) for role in inherited}, **changed}
            for role, image in images.items():
                try:
                    loaded = image and release_build.image_id(image) == image
                except subprocess.CalledProcessError:
                    loaded = False
                if not loaded:
                    raise ValueError('CANDIDATE_IMAGE_NOT_LOADED: ' + role)
            if secrets:
                old = Path(env_value(lines, 'PAIOS_SECRETS_DIR'))
                new = host.root / f'production-secrets-{target.name}'
                for path in (old, Path(str(old) + '-capability')):
                    if not path.is_dir() or path.is_symlink():
                        raise ValueError('IMAGES_MODE_SECRET_DIRECTORY_REQUIRED')
                for path in (new, Path(str(new) + '-capability')):
                    if os.path.lexists(path):
                        raise ValueError('IMAGES_MODE_SECRET_DIRECTORY_EXISTS: ' + path.name)
                for name in secrets:
                    if os.path.lexists(Path(str(old) + '-capability') / name):
                        raise ValueError('IMAGES_MODE_SECRET_EXISTS: ' + name)

            def compose(source, *, raw=True, candidate_env_file=None):
                files = release_files(current)
                path = files['compose']
                command = ['-' if arg == path else arg for arg in host.compose(current)]
                command[2:2] = ['--project-directory', str(Path(path).parent)]
                if candidate_env_file is not None and env:
                    write_env(candidate_env_file, lines, env)
                    command = [str(candidate_env_file) if arg == files['env_file'] else arg for arg in command]
                flags = ['--no-interpolate', '--no-normalize', '--no-path-resolution'] if raw else []
                result = subprocess.run([*command, '--profile', '*', 'config', *flags, '--format', 'json'], input=source,
                                        env=release_build.clean_env(), capture_output=True, text=True)
                if result.returncode:
                    raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: compose.file')
                return json.loads(result.stdout)

            repo = host.config['repo']
            changes = release_images.source_changes(repo, args.bundle, base, args.commit, changed,
                                                    args.accept_source, args.allow_remove, compose, bool(env))
            accepted = {'schema': 'paios.release-accepted.v1', 'commit': args.commit, 'images': images,
                        'staged_images': None, 'snapshot': None, 'raw_media_verified': False,
                        'accepted_at': now().isoformat(), 'stage': {'kind': 'pc1-rehearsal', 'run': args.rehearsal},
                        'inherited_roles': inherited}
            if target.exists():
                pending = target / '.release/accepted.json'
                if target.is_symlink() or not pending.is_file() or (target / '.release/env').exists():
                    raise ValueError('PRESERVE_EXISTING_RELEASE: ' + str(target))
                saved = json.loads(pending.read_text())
                if saved != {**accepted, 'accepted_at': saved['accepted_at']}:
                    raise ValueError('PRESERVE_EXISTING_RELEASE: ' + str(target))
                source = release_source.verify(repo, target)
                if source['base'] != base or source['commit'] != args.commit:
                    raise ValueError('PRESERVE_EXISTING_RELEASE: ' + str(target))
                accepted = saved
            result = {'mode': 'images', 'rehearsal': args.rehearsal, 'changed_roles': sorted(changed),
                      'inherited_roles': inherited, 'config_changes': changes}
            if args.dry_run:
                result.update(release=str(target), env_changes=sorted(env), accepted=accepted)
            else:
                if not target.exists():
                    release_source.fetch(repo, args.bundle)
                    target, _ = release_source.materialize(repo, args.commit, host.releases, base=base)
                    release_build.write(target / '.release/accepted.json', accepted)
                # Switch and its watchdog subprocesses may emit progress. Images stdout is the result contract.
                sys.stdout.flush()
                with os.fdopen(os.dup(1), 'w') as output, redirect_stdout(sys.stderr):
                    os.dup2(2, 1)
                    try:
                        receipt = switch(host, target, lock, copy_secrets=bool(secrets), env_changes=env, secrets=secrets)
                    finally:
                        os.dup2(output.fileno(), 1)
                result.update({k: receipt[k] for k in ('release_id', 'commit', 'watchdog', 'previous')})
        print(json.dumps(result))
    except (ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        code, _, detail = str(error).partition(': ')
        if not re.fullmatch(r'[A-Z][A-Z0-9_]+', code):
            code, detail = 'IMAGES_MODE_FAILED', type(error).__name__
        print(json.dumps({'failed': code, **({'detail': detail} if detail else {})}))
        return 1


def cmd_rollback(host, args):
    with host.locked(pointer_recovery=True):
        print(json.dumps(rollback(host, 'manual_emergency' if getattr(args, 'emergency', False) else 'manual',
                                  model_differences_ok=getattr(args, 'model_differences_ok', None))))


def candidate(host, request):
    while True:
        result = _candidate(host, request)
        if result.get('state') != 'rebuilding':
            return result


def _candidate(host, request):
    """Agent request: an exact base plus a patch from the coding workshop, through every gate up to accepted."""
    request = Path(request)
    spec = json.loads((request / 'request.json').read_text())
    # The spool is written by the build workshop: validate its two identifiers at this trust boundary.
    if not re.fullmatch(r'[0-9a-f]{12}', spec['request_id']) or not re.fullmatch(r'[0-9a-f]{40}', spec['base']):
        raise ValueError('INVALID_REQUEST')
    result = {'schema': 'paios.release-request-result.v1', 'request_id': spec['request_id'], 'base': spec['base'],
              'started_at': now().isoformat(), 'steps': {}, **{k: spec[k] for k in ('origin', 'description', 'captured_at') if k in spec}}
    result_path = request / 'result.json'
    def save():
        atomic_json(result_path, result, mode=0o644)
    step = 'source'
    try:
        with host.locked(wait=True) as lock:
            production = release_transfer.production_base(host.config)
            if result_path.exists():
                result = json.loads(result_path.read_text())
                if result.get('finished_at') and (not result.get('ready_for_production') or
                        production['commit'] in (result['base'], result.get('commit')) or
                        spec['request_id'] in production.get('closed_requests', [])):
                    return result
            step = 'parity'
            production = release_parity.ensure(host, lock)
            base = production['commit']
            if result['base'] != base:
                rebuilds = result.get('rebuilds', []) + [{'base': result['base'], 'commit': result.get('commit')}]
                result = {key: value for key, value in result.items() if key not in
                          ('commit', 'finished_at', 'accepted', 'transfer', 'owner_decision', 'protected_paths')}
                result.update(base=base, steps={}, state='rebuilding', ready_for_production=False, rebuilds=rebuilds)
            result['parity'] = {'equal': True, 'base': base}
            save()
            step = 'source'
            commit = result.get('commit')
            if not commit:
                ref = 'candidates/' + spec['request_id']
                saved = subprocess.run(['git', '-C', host.config['repo'], 'rev-parse', '--verify', '--quiet',
                                        'refs/paios/' + ref], capture_output=True, text=True)
                if saved.returncode not in (0, 1):
                    saved.check_returncode()
                reusable = saved.returncode == 0 and subprocess.run(['git', '-C', host.config['repo'],
                    'merge-base', '--is-ancestor', base, saved.stdout.strip()], capture_output=True).returncode == 0
                commit = saved.stdout.strip() if reusable else release_source.apply_patch(
                    host.config['repo'], base, request / 'candidate.patch', ref)
            result['commit'] = commit
            save()
            if protected := release_source.protected_changes(host.config['repo'], base, commit):
                decision = owner_decision(Path(host.config['exchange']) / 'decisions', spec['request_id'], base, commit,
                                          superseded_ok=True)
                if decision is None:
                    result.update(state='awaiting_owner', protected_paths=protected)
                    save()
                    request_notice(host, spec, 'release-approval-required', '这次修复涉及主人基线，需要主人确认后继续。',
                                   base=base, commit=commit, paths=protected)
                    return result
                result['owner_decision'] = decision
                result['state'] = 'approved'
                if not decision['approved']:
                    result.update(state='refused', finished_at=now().isoformat(), reason='OWNER_DECLINED_BASELINE_CHANGE')
                    save()
                    return result
            release = host.releases / commit[:8]
            if not release.exists():
                release, _ = release_source.materialize(host.config['repo'], commit, host.releases, base=base)
            state = release / '.release'
            result['steps']['source'] = 'passed'
            save()
            step = 'build'
            if not (state / 'build.json').exists():
                release_build.build(host.config, release)
            result['steps']['build'] = 'passed'
            save()
            step = 'suites'
            if (state / 'suites.json').exists():
                suites = json.loads((state / 'suites.json').read_text())
            else:
                model_source = host.model_source()
                baseline = release_build.baseline(host.config, host.release('current'), release, model_source=model_source)
                suites = release_build.suites(host.config, release, baseline, model_source=model_source)
            result['steps']['suites'] = 'passed' if suites['passed'] else {k: v['new_failures'] for k, v in suites['suites'].items()}
            save()
            if not suites['passed']:
                raise RuntimeError('SUITES_FAILED')
            step = 'staging'
            if not (state / 'accepted.json').exists() and host.release('current') == release:
                # A stopped restore already flipped staging; retry from its retained previous pointer.
                pointers = pointer_intent(host.root, include_done=True)
                if pointers is None or pointers['after'][0] != str(release):
                    raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
                host.unflip(pointers['before'])
            accepted = json.loads((state / 'accepted.json').read_text()) if (state / 'accepted.json').exists() else (
                stage(host, release, None, lock))
            result['steps']['staging'] = 'passed'
            result.update(accepted=accepted, ready_for_production=True)
            save()
            if release_transfer.production_base(host.config)['commit'] != base:
                result.update(state='rebuilding', ready_for_production=False)
                save()
                return result
            # The owner reads this line: the commit subject the repair builder wrote, bounded, from the host's own store.
            summary = release_source.git(host.config['repo'], 'log', '-1', '--format=%s', commit, text=True).strip()[:200]
            step = 'transfer'
            package = Path(host.config['exchange']) / 'candidates' / spec['request_id']
            if package.exists():
                manifest = json.loads((package / 'manifest.json').read_text())
                if manifest['base'] != base:
                    package.rename(package.with_name('.superseded-' + package.name + '-' + manifest['commit'][:8]))
            if not package.exists():
                result['transfer'] = release_transfer.export(host.config, release, result, summary)
            else:
                result['transfer'] = {'package': str(package), **{k: manifest[k] for k in ('delta_bytes', 'reused_bytes')}}
    except Exception as error:
        result.update(state='failed', ready_for_production=False)
        result['failure'] = step + ': ' + type(error).__name__
        result['finished_at'] = now().isoformat()
        save()
        task_failure(host, spec, step, type(error).__name__)
        raise
    result.update(state='accepted', finished_at=now().isoformat())
    save()
    return result


def cmd_requests(host, args):
    """Refresh the repair base from production, then process every queued agent request in order (path unit)."""
    host.refresh_base()
    release_parity.prepare_requests(host)
    status = 0
    for request in sorted(Path(host.config['requests']).glob('*/request.json')):
        result = request.parent / 'result.json'
        previous = json.loads(result.read_text()) if result.exists() else {}
        production = release_transfer.production_base(host.config)
        if request.parent.name.startswith('.') or request.parent.name in production.get('closed_requests', []) or (
                previous.get('finished_at') and (not previous.get('ready_for_production') or
                production['commit'] in (previous['base'], previous.get('commit')))):
            continue
        try:
            candidate(host, request.parent)
        except Exception:
            status = 1
    release_transfer.publish_requests(host.config)
    return status


# ---------------------------------------------------------------- production: 依米's repairs and her 「改回去」

TERMINAL = {'switched', 'switch_failed', 'refused', 'transfer_failed'}
PACKAGE = ('manifest.json', 'accepted.json', 'result.json', 'source.bundle', 'delta.tar')


def set_status(host, name, **fields):
    """The receipt 依米 reads through release_status (spool/status, readable by her container)."""
    path = Path(host.config['spool']) / 'status' / (name + '.json')
    value = {**(json.loads(path.read_text()) if path.exists() else {}), **fields, 'updated_at': now().isoformat()}
    release_build.write(path, value)
    path.chmod(0o644)
    return value


def owner_decision(directory, request_id, base, commit, superseded_ok=False):
    path = directory / (request_id + '.json')
    if not path.exists():
        return None
    decision = json.loads(path.read_text())
    if (decision.get('request_id'), decision.get('base'), decision.get('commit')) != (request_id, base, commit):
        if superseded_ok and decision.get('request_id') == request_id:
            return None
        raise ValueError('OWNER_DECISION_CANDIDATE_MISMATCH')
    if type(decision.get('approved')) is not bool:
        raise ValueError('INVALID_OWNER_DECISION')
    return decision


def request_notice(host, spec, kind, text, **event):
    """Keep the request's real owner and origin across the existing host notice exchange."""
    origin = spec.get('origin')
    if not origin:
        host.event('request_notice_missing_origin', request_id=spec['request_id'], notice_kind=kind)
        return
    directory = (Path(host.config['exchange']) / 'notices' if host.stage == 'staging'
                 else host.lock_path().parent / 'notices')
    release_notice.queue(directory, release_notice.body(spec, kind, text, **event))
    if host.stage == 'staging':
        release_transfer.share_notices(host.config)


def task_failure(host, spec, stage, error):
    if not spec.get('origin'):
        host.event('request_notice_missing_origin', request_id=spec['request_id'], notice_kind='task-failure')
        return
    directory = (Path(host.config['exchange']) / 'notices' if host.stage == 'staging'
                 else host.lock_path().parent / 'notices')
    release_notice.queue(directory, release_notice.failure(spec, stage, error))
    if host.stage == 'staging':
        release_transfer.share_notices(host.config)


def import_request_notices(host):
    """Reuse status receipts for import progress; notice IDs remain stable across host retries."""
    for path in sorted((Path(host.config['incoming']) / 'notices').glob('*.json')):
        body = json.loads(path.read_text())
        event, request_id = body['system_event'], body['system_event']['request_id']
        if not re.fullmatch(r'[0-9a-f]{12}', request_id):
            raise ValueError('INVALID_REQUEST_NOTICE')
        status_path = Path(host.config['spool']) / 'status' / (request_id + '.json')
        status = json.loads(status_path.read_text()) if status_path.exists() else {}
        marker = event['type'] + '_queued'
        if status.get(marker):
            continue
        directory = host.lock_path().parent / 'notices'
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        atomic_json(directory / path.name, body)
        fields = {marker: True, 'origin': {k: body[k] for k in ('principal_id', 'device_id')}}
        if event['type'] == 'release_approval_required':
            fields.update(project_result(status, {'state': 'awaiting_owner', 'base': event['base'],
                          'commit': event['commit'], 'protected_paths': event['paths']}))
        else:
            fields.update(state='failed', failure=event['failure']['answer'])
        set_status(host, request_id, **fields)


def notice(host, kind, release_id, text, *, fixed=False, captured_at=None, **event):
    """Queue an owner notice through the existing scheduled-delivery contracts."""
    if not host.config.get('owner'):
        host.event('notice_skipped_no_owner', notice_kind=kind, release_id=release_id, **event)
        return
    body = {**host.config['owner'], 'id': f'{kind}:{release_id}', 'text': text,
            'captured_at': captured_at or now().strftime('%Y-%m-%dT%H:%M:%S.000Z')}
    if not fixed:
        body['system_event'] = {'type': kind.replace('-', '_'), 'release_id': release_id, **event}
    directory = host.lock_path().parent / 'notices'
    directory.mkdir(mode=0o700, exist_ok=True)
    release_notice.queue(directory, body)


def deliver_notices(host):
    """At least once: the gateway deduplicates by notice id, and a notice stays queued while the owner is unreachable."""
    for path in sorted((host.lock_path().parent / 'notices').glob('*.json')):
        body = json.loads(path.read_text())
        try:
            release_checks.notice(host.runner(host.release('current')), host.suffix, body)
        except (subprocess.CalledProcessError, ValueError) as error:
            host.event('notice_pending', id=body['id'], reason=type(error).__name__)
            continue
        path.unlink()
        host.event('notice_delivered', id=body['id'])


def idle(host):
    """The switch's own drain authority: owner call, native runs and delegations, errands, faults, OOM."""
    try:
        return release_checks.drain(host.runner(host.release('current')), host.suffix)['passed']
    except (ValueError, subprocess.CalledProcessError):
        return False


def rollback_requests(host):
    """依米's 「改回去」: undo the latest switch at the next idle moment, then tell the owner."""
    pending = sorted(p for p in (Path(host.config['spool']) / 'rollback').glob('*.json') if re.fullmatch(r'[0-9a-f]{12}\.json', p.name))
    if not pending:
        return None
    names = ['rollback-' + path.stem for path in pending]
    latest, current = host.latest(), host.release('current')
    if not latest or latest['event'] not in ('switch_passed', 'switch_kept') or latest.get('candidate') != str(current):
        for name, path in zip(names, pending):
            set_status(host, name, state='refused', reason='NOT_THE_LATEST_SWITCH: the running release is already a rollback target or was never switched in')
            path.unlink()
        return 'refused'
    if not idle(host):
        for name in names:
            set_status(host, name, state='waiting_idle')
        return 'waiting_idle'
    request = current / '.release/request.json'
    spec = json.loads(request.read_text()) if request.exists() else None
    request_id = spec['request_id'] if spec else None
    try:
        receipt = rollback(host, 'owner_request')
    except BaseException as error:
        if spec:
            task_failure(host, spec, 'rollback', type(error).__name__)
        for name, path in zip(names, pending):
            set_status(host, name, state='failed', reason='rollback: ' + type(error).__name__)
            path.unlink()
        raise
    notice(host, 'release-reverted', latest['release_id'], '系统消息：已按你的要求换回上一个版本。',
           commit=host.commit(host.release('current')), **({'request_id': request_id} if request_id else {}))
    for name, path in zip(names, pending):
        set_status(host, name, state='done', undone=latest['release_id'], **receipt)
        path.unlink()
    return 'done'


def ship_package(host, lock, package):
    manifest = json.loads((package / 'manifest.json').read_text())
    try:
        return _ship_package(host, lock, package)
    except Exception as error:
        set_status(host, manifest['request_id'], state='failed', reason=type(error).__name__)
        task_failure(host, manifest, 'production', type(error).__name__)
        raise


def _ship_package(host, lock, package):
    """Switch one verified agent candidate at an idle moment; every refusal is a receipt, never a partial switch."""
    manifest = json.loads((package / 'manifest.json').read_text())
    request_id, repo = manifest['request_id'], host.config['repo']
    if package.name != request_id or not re.fullmatch(r'[0-9a-f]{12}', request_id):
        raise ValueError('INVALID_PACKAGE: ' + package.name)
    def stop(state, reason):
        set_status(host, request_id, state=state, reason=reason)
        if state != 'switched' and reason != 'OWNER_DECLINED_BASELINE_CHANGE':
            task_failure(host, manifest, state, (reason or state).split(':', 1)[0])
        shutil.rmtree(package)
        return state
    base = host.commit(host.release('current'))
    set_status(host, request_id, state='verifying', commit=manifest['commit'], base=manifest['base'],
               **{k: manifest[k] for k in ('origin',) if k in manifest})
    if not json.loads((package / 'result.json').read_text()).get('ready_for_production'):
        return stop('refused', 'NOT_READY: the build host did not accept this candidate')
    if manifest['base'] != base:
        return stop('stale_base', f"built on {manifest['base'][:8]} but production runs {base[:8]}; repair again on the new base")
    # Production independently checks the owner decision for this exact immutable candidate.
    release_source.fetch(repo, package / 'source.bundle')
    if protected := release_source.protected_changes(repo, base, manifest['commit']):
        decision = owner_decision(Path(host.config['spool']) / 'decisions', request_id, base, manifest['commit'], superseded_ok=True)
        if decision is None:
            set_status(host, request_id, state='awaiting_owner', protected_paths=protected)
            request_notice(host, manifest, 'release-approval-required', '这次修复涉及主人基线，需要主人确认后继续。',
                           base=base, commit=manifest['commit'], paths=protected)
            return 'awaiting_owner'
        if not decision['approved']:
            return stop('refused', 'OWNER_DECLINED_BASELINE_CHANGE')
    summary = release_source.git(repo, 'log', '-1', '--format=%s', manifest['commit'], text=True).strip()[:200]
    set_status(host, request_id, summary=summary)
    if not host.config.get('auto_switch'):
        set_status(host, request_id, state='automatic_switch_disabled')
        return 'automatic_switch_disabled'
    if not idle(host):
        set_status(host, request_id, state='waiting_idle')
        return 'waiting_idle'
    try:
        set_status(host, request_id, transfer=release_transfer.load(host.config, package))
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        return stop('transfer_failed', type(error).__name__)
    release = host.releases / manifest['commit'][:8]
    if not release.exists():
        release, _ = release_source.materialize(repo, manifest['commit'], host.releases, base=base)
    shutil.copyfile(package / 'accepted.json', release / '.release/accepted.json')
    release_build.write(release / '.release/request.json', {**manifest, 'summary': summary})
    try:
        receipt = switch(host, release, lock)
    except Exception as error:
        if str(error).startswith('DRAIN_FAILED'):
            set_status(host, request_id, state='waiting_idle')
            return 'waiting_idle'
        return stop('switch_failed', type(error).__name__)
    notice(host, 'release-shipped', receipt['release_id'],
           f'系统消息：依米修好了「{summary}」，已在空闲时上线（修复单 {request_id}）。新版本有自动回退保护；不满意的话，跟依米说一声想用回之前的版本就行。',
           request_id=request_id, commit=manifest['commit'])
    set_status(host, request_id, release_id=receipt['release_id'], watchdog=receipt.get('watchdog'))
    return stop('switched', None)


def production_state(host):
    return release_identity.capture(host)


def record_identity(host, *, snapshot_required=True, dry_run=False):
    """Self ship and the lead's deploy kit both enter here under the production release lock."""
    if host.stage != 'production':
        raise ValueError('PRODUCTION_IDENTITY_ONLY')
    state = production_state(host) if snapshot_required else release_identity.capture(
        host, snapshot_required=False, roles_required=False)
    if spool := host.config.get('spool'):
        state['closed_requests'] = [p.stem for p in (Path(spool) / 'status').glob('*.json')
                                    if json.loads(p.read_text()).get('state') in TERMINAL]
    if dry_run:
        return state
    if snapshot_required or host.config.get('exchange_remote'):
        state['sync'] = release_transfer.production_package(host, state)
    # This is the existing production state. Exchange publication is only its transported view.
    atomic_json(host.lock_path().parent / 'production.json', state)
    release_transfer.publish(host.config, state)
    return state


def publish_runtime(host):
    """Publish source outcomes and the derived release pointers, event log and request receipts."""
    builder = Path(host.config['incoming']) / 'requests.json'
    builder_requests = json.loads(builder.read_text()) if builder.exists() else None
    for result in builder_requests or []:
        request_id = result['request_id']
        if not re.fullmatch(r'[0-9a-f]{12}', request_id):
            raise ValueError('INVALID_REQUEST')
        path = Path(host.config['spool']) / 'status' / (request_id + '.json')
        receipt = json.loads(path.read_text()) if path.exists() else None
        projected = project_result(receipt, result)
        if projected != receipt:
            set_status(host, request_id, **projected)
    def pointer(name):
        path = host.root / name
        if not path.exists():
            return None
        selected = host.release(name)
        return {'release': selected.name, 'commit': host.commit(selected)}
    fields = ('state', 'base', 'commit', 'summary', 'updated_at', 'release_id', 'ready_for_production',
              'finished_at', 'reason', 'failure')
    requests = [{ 'request_id': p.stem, **{k: value[k] for k in fields if k in value}}
                for p in sorted((Path(host.config['spool']) / 'status').glob('*.json'))[-50:]
                if p.stem != 'runtime' for value in [json.loads(p.read_text())]]
    events = host.lock_path().parent / 'events.jsonl'
    recent = [{k: row[k] for k in ('event', 'at', 'release_id', 'commit', 'request_id') if k in row}
              for line in (events.read_text().splitlines()[-30:] if events.exists() else [])
              for row in [json.loads(line)]]
    health = {row['Config']['Labels']['com.docker.compose.service']: {
        'running': row['State']['Running'], 'status': row['State']['Status'], 'oom_killed': row['State']['OOMKilled'],
        'health': row['State'].get('Health', {}).get('Status', 'none'), 'restarts': row['RestartCount']}
        for row in release_checks.containers(host.runner(host.release('current')))
        if row['Config']['Labels']['com.docker.compose.service'] in {'gateway' + host.suffix, 'hermes' + host.suffix}}
    set_status(host, 'runtime', current=pointer('current'), previous=pointer('previous'), recent=recent,
               requests=requests, health=health, builder_requests=builder_requests,
               parity=(json.loads((Path(host.config['incoming']) / 'parity.json').read_text())
                       if (Path(host.config['incoming']) / 'parity.json').exists() else None))


def cmd_ship(host, args):
    """Production timer/path unit: 「改回去」 requests and notices first (they never wait on the build host), then
    publish production's state, pull new packages and switch at most one verified candidate at an idle moment."""
    with host.locked():
        rollback_requests(host)
        deliver_notices(host)
        before = host.commit(host.release('current'))
    status = Path(host.config['spool']) / 'status'
    decided = {p.stem for p in status.glob('*.json') if json.loads(p.read_text()).get('state') in TERMINAL}
    try:
        release_transfer.publish_decisions(host.config)
        with host.locked():
            record_identity(host)
        release_transfer.fetch(host.config, decided)
    except subprocess.CalledProcessError as error:
        host.event('exchange_unreachable', reason=type(error).__name__)
    incoming = Path(host.config['incoming']) / 'candidates'
    packages = sorted((p for p in incoming.glob('*') if p.name not in decided and all((p / f).exists() for f in PACKAGE)),
                      key=lambda p: p.stat().st_mtime) if incoming.is_dir() else []
    with host.locked() as lock:
        import_request_notices(host)
        for package in packages:
            if ship_package(host, lock, package) in ('waiting_idle', 'awaiting_owner', 'automatic_switch_disabled', 'switched', 'switch_failed'):
                break
        deliver_notices(host)
        publish_runtime(host)
        if host.commit(host.release('current')) != before:
            try:
                record_identity(host)
            except subprocess.CalledProcessError as error:
                host.event('exchange_unreachable', reason=type(error).__name__)


def cmd_identity(host, args):
    with host.locked():
        value = record_identity(host, snapshot_required=False, dry_run=args.dry_run)
    print(json.dumps(value))


def cmd_parity(host, args):
    if args.production_record and args.staging_record and args.dry_run:
        value = release_identity.compare(json.loads(Path(args.production_record).read_text()),
                                         json.loads(Path(args.staging_record).read_text()))
        if args.command == 'sync':
            value['actions'] = [] if value['equal'] else release_parity.ACTIONS
    else:
        if host.stage != 'staging':
            raise ValueError('PARITY_REQUIRES_STAGING_HOST')
        with host.locked() as lock:
            if args.command == 'sync':
                value = release_parity.ensure(host, lock, dry_run=args.dry_run)
            else:
                value = release_parity.inspect(host, release_transfer.production_base(host.config))
                if not args.dry_run:
                    release_parity.publish_report(host, value)
    print(json.dumps(value))
    return 0 if args.command == 'sync' or value['equal'] else 1


# Host files that can name a release directory: systemd units and drop-ins, plus the host's release/snapshot settings.
REFERENCE_ROOTS = ('/etc/systemd/system', '/run/systemd/system', '/run/systemd/transient', '/etc/paios')
UNIT_SUFFIXES = {'.service', '.socket', '.timer', '.path', '.mount', '.automount', '.swap', '.target', '.slice', '.scope'}


def containers_inspected():
    """Every container, running or stopped: a stopped one still needs its mount sources and image to start."""
    containers = subprocess.run(['docker', 'ps', '-aq'], check=True, capture_output=True, text=True).stdout.split()
    return json.loads(subprocess.run(['docker', 'inspect', *containers], check=True, capture_output=True,
                                     text=True).stdout) if containers else []


def release_references(host, inspected):
    """Why a release directory is still in use besides the pointers: a container mount or a file which systemd
    loads (unit, drop-in) or which names host settings. Inactive backups such as `x.conf.pre-n10` are not loaded."""
    references = {}
    def hold(release, reason):
        references.setdefault(release, []).append(reason)
    releases = {p.resolve() for p in host.releases.iterdir() if p.is_dir()}
    def owner(path):
        path = Path(path).resolve()
        return next((r for r in (path, *path.parents) if r in releases), None)
    for container in inspected:
        for mount in container['Mounts']:
            if mount.get('Type', 'bind') == 'bind' and (release := owner(mount['Source'])):
                hold(release, f"mount:{container['Name'].lstrip('/')}:{mount['Destination']}")
    patterns = [(release, re.compile(re.escape(str(alias)) + r'(?![\w.-])'))
                for release in releases for alias in {release, host.releases / release.name}]
    for root in map(Path, host.config.get('reference_roots', REFERENCE_ROOTS)):
        for path in sorted(root.rglob('*')) if root.is_dir() else []:
            if not path.is_file() or not (path.suffix in UNIT_SUFFIXES or path.suffix == '.json'
                                          or (path.suffix == '.conf' and path.parent.name.endswith('.d'))):
                continue
            for number, line in enumerate(path.read_text(errors='replace').splitlines(), 1):
                for release, pattern in patterns:
                    if pattern.search(line):
                        hold(release, f'file:{path}:{number}')
    return {release: sorted(set(reasons)) for release, reasons in references.items()}


def cmd_prune(host, args):
    """Keep current and previous; keep any other release only while something still uses it, and say what.

    --release NAME limits removal to those release directories (and the images only they use). --retire-previous
    retires the previous release too: an owner decision that no rollback is wanted (the kit gates and records it).
    Its pointer is dropped first, through the pointer authority, so nothing can roll back to a removed release; an
    armed watchdog whose rollback target is that release refuses it. The next switch sets previous as usual."""
    only, retiring = set(getattr(args, 'release', None) or ()), getattr(args, 'retire_previous', False)
    with host.locked():
        current = host.release('current')
        kept = {current: ['current']}
        previous = host.release('previous') if (host.root / 'previous').exists() else None
        if retiring:
            if previous is None or previous == current:
                raise ValueError('RELEASE_PREVIOUS_REQUIRED')
            contract = host.lock_path().parent / 'release.json'
            if contract.exists() and json.loads(contract.read_text()).get('previous_release') == str(previous):
                raise ValueError('RELEASE_WATCHDOG_ARMED_ON_PREVIOUS')
            only = only and only | {previous.name, 'previous'}
        elif previous is not None:
            kept.setdefault(previous, []).append('previous')
        inspected = containers_inspected()
        in_use = {c['Image'] for c in inspected}
        def images(release):
            build, accepted = release / '.release/build.json', release / '.release/accepted.json'
            if build.exists():
                return {i['id'] for i in json.loads(build.read_text())['images'].values()}
            return set(json.loads(accepted.read_text())['images'].values()) if accepted.exists() else set()
        seed = host.config.get('hermes_source')
        seed = Path(seed).absolute() if seed and '://' not in seed else None
        if seed is not None and seed.is_dir():
            # The configured source can live under an old release even when its final component is a symlink.
            for release in (p.resolve() for p in (seed, *seed.parents) if p.parent == host.releases):
                kept.setdefault(release, []).append('hermes_source')
        for release, reasons in release_references(host, inspected).items():
            kept.setdefault(release, []).extend(reasons)
        keep = set(kept)
        kept_images = set().union(*(images(r) for r in keep)) | in_use
        plan = [{'release': str(release), 'images': sorted(images(release) - kept_images)}
                for release in sorted(p for p in host.releases.iterdir() if p.is_dir() and p.resolve() not in keep)
                if not only or release.name in only or (retiring and release.resolve() == previous)]
        natives = {(r / 'deploy/cloud/.build/hermes').resolve() for r in keep}
        native_root = Path(host.config.get('native_root', host.root / 'hermes-native'))
        if seed is not None and seed.is_dir() and seed.resolve().is_relative_to(native_root.resolve()):
            natives.add(seed.resolve())
        stale_natives = [str(p) for p in native_root.iterdir()
                         if not any(p.resolve() == n or p.resolve() in n.parents for n in natives)] if native_root.is_dir() else []
        if only:  # a limited prune removes only the native trees of the releases it removes
            mine = {(Path(row['release']) / 'deploy/cloud/.build/hermes').resolve() for row in plan}
            stale_natives = [p for p in stale_natives if Path(p).resolve() in mine]
        snapshot = release_data_reset.expired_keep_snapshot(host)
        print(json.dumps({'keep': sorted(map(str, keep)), 'kept': {str(r): reasons for r, reasons in sorted(kept.items())},
                          'remove': plan, 'native_remove': stale_natives, 'keep_snapshot_remove': snapshot,
                          'retire_previous': str(previous) if retiring else None, 'execute': args.execute}, indent=2))
        if args.execute:
            if retiring:
                move_pair(host.root, [current, None], context={'operation': 'retire_previous', 'previous': str(previous)})
            if snapshot:
                shutil.rmtree(snapshot)
            for row in plan:
                for image in row['images']:
                    subprocess.run(['docker', 'image', 'rm', image], capture_output=True)
                shutil.rmtree(row['release'])
            for path in stale_natives:
                shutil.rmtree(path)


FRONT_LIVE_VARIABLE = 'PAIOS_FRONT_LIVE_DIR'


def front_plan(planned, inspection, targets):
    """Recreating front may change only where its two config files live: same image, same bytes in every other bind."""
    binds = {volume['target']: Path(volume['source']).resolve() for volume in planned['volumes'] if volume['type'] == 'bind'}
    if {key: str(binds[key]) if key in binds else None for key in FRONT_MOUNTS} != targets:
        raise ValueError('FRONT_REBIND_PLAN_MISMATCH')
    if release_build.image_id(planned['image']) != inspection['Image']:
        raise ValueError('FRONT_REBIND_IMAGE_CHANGED')
    live = {mount['Destination']: Path(mount['Source']).resolve() for mount in inspection['Mounts']}
    drift = sorted(target for target, source in binds.items() if target in live and target not in FRONT_MOUNTS
                   and source != live[target] and not (source.is_file() and live[target].is_file()
                                                       and source.read_bytes() == live[target].read_bytes()))
    if drift:
        raise ValueError('FRONT_REBIND_MOUNT_DRIFT: ' + ','.join(drift))


def front_namespace(host, planned, inspection):
    """The containers inside the front's network namespace; each must be a declared service so Compose can rebuild it."""
    modes = {'container:' + inspection['Id'], 'container:' + inspection['Name'].lstrip('/')}
    attached = [c for c in containers_inspected() if c['HostConfig']['NetworkMode'] in modes]
    services = {c['Config']['Labels'].get('com.docker.compose.service') for c in attached
                if c['Config']['Labels'].get('com.docker.compose.oneoff', 'False') == 'False'}
    declared = {name for name, service in planned.items() if service.get('network_mode') == 'service:front' + host.suffix}
    if services - declared:
        raise ValueError('FRONT_REBIND_UNDECLARED_DEPENDENT: ' + ','.join(sorted(map(str, services - declared))))
    running = [c for c in attached if c['State']['Running']]
    return sorted(services), [c['Id'] for c in running], {
        c['Config']['Labels']['com.docker.compose.service']: c['Image'] for c in running
        if c['Config']['Labels'].get('com.docker.compose.oneoff', 'False') == 'False'}


def front_restart(host, current, run, target, services, images):
    """Every member re-joins the new namespace, then the official start order brings the stack back on its images."""
    if services:
        run(['up', '--no-start', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', *services], capture_output=True)
    start(host, current, run, target)
    active = run(['ps', '--status', 'running', '--services'], capture_output=True, text=True).stdout.split()
    if rest := sorted(set(images) - set(active)):
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', *rest], capture_output=True)
    target['postcheck'] = release_checks.postcheck(run, host.suffix, expected=images,
                                                   edge_forward='edge-forward' in host.config['profiles'],
                                                   release=current, services=host.definition(current)['services'])
    if not target['postcheck']['passed']:
        raise RuntimeError('POSTCHECK_FAILED')


def front_rebind(host, live_dir):
    """Move the live front's config mounts out of release directories into a host-owned one. A switch rewrites those
    files in place and never recreates front, so a front created from an old release otherwise pins it forever."""
    live_dir = Path(live_dir)
    if not live_dir.is_absolute() or host.releases.resolve() in (live_dir.resolve(), *live_dir.resolve().parents):
        raise ValueError('FRONT_LIVE_DIR_INVALID')
    current, s = host.release('current'), host.suffix
    records = front_records(host.releases)
    old = live_front(host)
    old_dir = Path(old[1][FRONT_MOUNTS[0]]).parent
    if front_files(host, old_dir) != old[1]:
        raise ValueError('FRONT_REBIND_SOURCES_UNRESTORABLE')
    live_dir.mkdir(parents=True, exist_ok=True)
    live_dir = live_dir.resolve()
    targets = front_files(host, live_dir)
    env = release_files(current)['env_file']
    lines = read_env(env)
    receipt = {'schema': 'paios.front-rebind.v1', 'attempt': now().strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12],
               'release': str(current), 'from': {'container': old[0], 'mount_sources': old[1]},
               'to': {'mount_sources': targets}, 'started_at': now().isoformat()}
    path = current / '.release' / f"front-rebind-{receipt['attempt']}.json"
    run = host.runner(current)
    def finish(path, record, binding):
        done = binding[1] == record['to']['mount_sources']
        # Both a normal completion and recovery must leave the retained release on the same live directory.
        if done and (host.root / 'previous').exists():
            previous = release_files(host.release('previous'))['env_file']
            directory = str(Path(binding[1][FRONT_MOUNTS[0]]).parent)
            write_env(previous, read_env(previous), {FRONT_LIVE_VARIABLE: directory})
        record.update(state='done' if done else 'reverted', container=binding[0], finished_at=now().isoformat())
        release_build.write(path, record)
        return record
    for prior in sorted((current / '.release').glob('front-rebind-*.json')):
        unfinished = json.loads(prior.read_text())
        if unfinished['state'] not in ('stopping', 'front_recreated'):
            continue
        # The process died while the stack was down: finish on whichever binding the live front has now.
        if old[1] not in (unfinished['from']['mount_sources'], unfinished['to']['mount_sources']):
            raise ValueError('FRONT_REBIND_RECOVERY_REQUIRED: ' + str(prior))
        write_env(env, lines, {FRONT_LIVE_VARIABLE: str(old_dir)})
        unfinished['resumed_records'] = rebind_front_records(
            records, (unfinished['from']['container'], unfinished['from']['mount_sources']), old)
        front_restart(host, current, run, unfinished, unfinished['services'], unfinished['images'])
        return finish(prior, unfinished, old)
    if old[1] == targets:
        write_env(env, lines, {FRONT_LIVE_VARIABLE: str(live_dir)})
        return {**receipt, 'state': 'already_bound'}
    inspection = json.loads(subprocess.run(['docker', 'inspect', old[0]], check=True, capture_output=True, text=True).stdout)[0]
    try:
        write_env(env, lines, {FRONT_LIVE_VARIABLE: str(live_dir)})
        planned = host.definition(current)['services']
        front_plan(planned['front' + s], inspection, targets)
        services, stop, images = front_namespace(host, planned, inspection)
        images['front' + s] = inspection['Image']
        receipt['sha256'] = copy_front(old[1], targets)
        receipt['drain'] = release_checks.drain(run, s)
        if not receipt['drain']['passed']:
            raise RuntimeError('DRAIN_FAILED')
    except BaseException as error:
        write_env(env, lines, {})
        receipt.update(state='refused', failure=type(error).__name__ + ': ' + str(error)[:500])
        release_build.write(path, receipt)
        raise
    receipt.update(state='stopping', services=services, images=images)
    release_build.write(path, receipt)
    bound = old
    def recreate(directory):
        write_env(env, lines, {FRONT_LIVE_VARIABLE: str(directory)})
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', 'front' + s], capture_output=True)
        return live_front(host)
    def restart(target):
        front_restart(host, current, run, target, services, images)
    try:
        if stop:
            subprocess.run(['docker', 'stop', '-t', '120', *stop], check=True, capture_output=True)
        new = recreate(live_dir)
        if new[1] != targets:
            raise ValueError('FRONT_REBIND_NOT_BOUND')
        if nginx(new[0], '-t', '-q'):
            raise RuntimeError('FRONT_CONFIG_INVALID')
        receipt['rebound_records'] = rebind_front_records(records, bound, new)
        bound = new
        receipt.update(state='front_recreated', container=new[0])
        release_build.write(path, receipt)
        restart(receipt)
    except BaseException as error:
        receipt['failure'] = type(error).__name__ + ': ' + str(error)[:500]
        try:
            reverted = recreate(old_dir)
            if reverted[1] != old[1]:
                raise ValueError('FRONT_REBIND_REVERT_NOT_BOUND')
            receipt['reverted_records'] = rebind_front_records(front_records(host.releases), bound, reverted)
            receipt['container'] = reverted[0]
            restart(receipt.setdefault('restart', {}))
            receipt['state'] = 'reverted'
        except BaseException as failure:
            receipt.update(state='revert_failed', revert_failure=type(failure).__name__ + ': ' + str(failure)[:500])
            raise
        finally:
            release_build.write(path, receipt)
        raise
    return finish(path, receipt, new)


def cmd_front_rebind(host, args):
    with host.locked():
        receipt = front_rebind(host, args.live_dir)
    print(json.dumps({k: receipt.get(k) for k in ('attempt', 'state', 'container', 'services', 'rebound_records', 'to')}))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--config', default='/etc/paios/release.json')
    commands = parser.add_subparsers(dest='command', required=True)
    p = commands.add_parser('adopt'); p.add_argument('release'); p.add_argument('--env', required=True); p.add_argument('--commit', required=True)
    p = commands.add_parser('source'); p.add_argument('commit'); p.add_argument('--bundle'); p.add_argument('--base')
    p = commands.add_parser('images')
    for flag in ('commit', 'bundle', 'rehearsal'):
        p.add_argument('--' + flag, required=True)
    for flag in ('image', 'env', 'accept-source', 'allow-remove', 'secret'):
        p.add_argument('--' + flag, action='append', default=[])
    p.add_argument('--dry-run', action='store_true')
    for name in ('build', 'suites', 'accept'):
        commands.add_parser(name).add_argument('release')
    p = commands.add_parser('stage'); p.add_argument('release'); p.add_argument('--snapshot')
    p = commands.add_parser('switch'); p.add_argument('release'); p.add_argument('--accepted'); p.add_argument('--front-sha')
    p.add_argument('--copy-secrets', action='store_true')
    p.add_argument('--no-auto-rollback', action='store_true',
                   help='owner-only: keep the candidate current if it fails; requires --owner-authorization')
    p.add_argument('--owner-authorization', help='reviewed paios.owner-no-auto-rollback.v1 file for this commit')
    p = commands.add_parser('data-reset', help='RQ-102 one-time history deletion on the current release')
    p.add_argument('action', choices=['plan', 'coverage', 'delete', 'keep-remaining', 'recheck', 'restore-volume',
                                      'restore-keep'])
    p.add_argument('--operator-apply-rq102', action='store_true')
    p.add_argument('--owner-confirmed', action='store_true', help='keep-remaining / recheck / restore-volume / restore-keep: the owner confirmed')
    p.add_argument('--cold', choices=['untouched', 'delete'])
    p.add_argument('--backup-command')
    p.add_argument('--verify-hashes', action='store_true')
    p = commands.add_parser('rollback')
    p.add_argument('--model-differences-ok', help="digest of the model differences the owner approved")
    p.add_argument('--emergency', action='store_true', help='restore service now; model differences are reported, not gated')
    p = commands.add_parser('candidate'); p.add_argument('request')
    commands.add_parser('requests')
    commands.add_parser('ship')
    p = commands.add_parser('identity'); p.add_argument('--dry-run', action='store_true')
    for name in ('parity', 'sync'):
        p = commands.add_parser(name)
        p.add_argument('--dry-run', action='store_true')
        p.add_argument('--production-record'); p.add_argument('--staging-record')
    p = commands.add_parser('prune'); p.add_argument('--execute', action='store_true')
    p.add_argument('--release', action='append', help='remove only these release directory names')
    p.add_argument('--retire-previous', action='store_true',
                   help='also retire the previous release (an owner no-rollback decision); drops its pointer first')
    p = commands.add_parser('front-rebind'); p.add_argument('--live-dir', required=True)
    args = parser.parse_args()
    os.umask(0o077)
    record_only = args.command in ('parity', 'sync') and args.dry_run and args.production_record and args.staging_record
    host = None if record_only else Host(json.loads(Path(args.config).read_text()))
    handler = {'adopt': cmd_adopt, 'source': cmd_source, 'images': cmd_images, 'build': cmd_build, 'suites': cmd_suites, 'stage': cmd_stage,
               'accept': cmd_accept, 'switch': cmd_switch, 'rollback': cmd_rollback, 'candidate': lambda h, a: candidate(h, a.request) and 0,
               'requests': cmd_requests, 'ship': cmd_ship, 'identity': cmd_identity, 'parity': cmd_parity,
               'sync': cmd_parity, 'prune': cmd_prune, 'front-rebind': cmd_front_rebind, 'data-reset': release_data_reset.command}[args.command]
    return handler(host, args) or 0


if __name__ == '__main__':
    sys.exit(main())
