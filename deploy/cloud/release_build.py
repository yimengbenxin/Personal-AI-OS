# AI_NATIVE_SPEC
# role: core
# responsibility: Execute build-host release steps: serial image builds, in-image core test suites, and real-data staging verification.
# invariants: Runs under the build host release lock and writes immutable image-ID-bound receipts into <release>/.release/.
# forbidden: Do not run builds, suites, and staging concurrently on the build host or emit receipts unbound to built image IDs.
# entry_usage: Imported by release.py to orchestrate build-host candidate qualification and receipt generation.
"""Build host steps of a release: serial image build, core suites inside the candidate images, real-data staging.

All three run under the build host's single release lock, so builds, suites and staging never compete for its CPU,
memory or disk. Receipts are written into `<release>/.release/` and bind every result to the same immutable image IDs.
"""
from datetime import datetime, timezone
from contextlib import contextmanager, nullcontext
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time

import release_migrations
import release_source
import suite_list
from watchdog_platform import atomic_write

ROLES = ('gateway', 'hermes', 'front', 'workshop', 'watchdog')
SUITE_ROLES = ('gateway', 'hermes')
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')
BACKEND = '/opt/paios/01-product-half-finished/backend'
SUITE_FIXTURES = (
    'tests', 'deploy', 'scripts',
    '01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/'
    'PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Contracts',
    '01-product-half-finished/glasses-android/app/src/main/java/com/personalaios/glasses/CompanionService.kt',
    '01-product-half-finished/glasses-android/app/src/test/resources/formal-message.v1.json',
    '01-product-half-finished/rayneo-android/app/src/debug/assets/rayneo_debug_local_audio.pcm.gz.b64',
)
NODE_TEST = 'node --test --test-concurrency=1 --test-reporter=spec'
PHONE_UNITTEST = '/opt/paios-phone/bin/python -m unittest'
NATIVE_GATEWAY = ('mac-product-provision-config', 'self-mcp')
NATIVE_INTEGRATION = ('cron-lineage', 'native-producer-contract', 'standing-watch', 'voiceprint-authority')
CARE_NATIVE = '^legacy care run tools retain native isolation across provider HTTP$'
LISTED = suite_list.load()['suites']


def workdir(name):
    return '/opt/paios/' + LISTED[name]['dir']


def node_command(name, split=(), flags=''):
    """The list's glob for a Node suite as one extglob, minus the files that run in the Hermes image instead."""
    spec = LISTED[name]
    stems = [Path(g).name.removesuffix('.test.ts') for g in spec.get('exclude', [])] + list(split)
    files = spec['include'][0].replace('*', '!(' + '|'.join(stems) + ')', 1) if stems else spec['include'][0]
    return ' '.join(filter(None, [NODE_TEST, *spec.get('node_args', []), flags, files]))


def pytest_command(name):
    spec = LISTED[name]
    return ' '.join(['PYTHONPATH=/opt/release-pytest:/opt/hermes:/opt/paios /opt/hermes/.venv/bin/python -m pytest -q -p no:cacheprovider',
                     *spec.get('pytest_args', []), *spec['include']])


# Which suites run in this release image, and how, is this file's; which tests a suite holds is the list's
# (deploy/cloud/test-suites.json). A listed suite is either here or carries `not_in_release` with its reason.
# Cross-native consumers run with Hermes Python and the exact gateway backend; ordinary JS keeps shipped Node 24.
SUITES = {
    'gateway': ('gateway', workdir('gateway'), node_command('gateway', NATIVE_GATEWAY)),
    'integration': ('gateway', workdir('integration'),
                    node_command('integration', NATIVE_INTEGRATION, "--test-skip-pattern='" + CARE_NATIVE + "'")),
    'platform-data': ('gateway', workdir('platform-data'), node_command('platform-data')),
    'native-gateway': ('hermes', workdir('gateway'), NODE_TEST + ' ' + ' '.join('tests/' + name + '.test.ts' for name in NATIVE_GATEWAY)),
    'native-integration': ('hermes', workdir('integration'),
                           'status=0; ' + NODE_TEST + ' ' + ' '.join('tests/' + name + '.test.ts' for name in NATIVE_INTEGRATION)
                           + ' || status=$?; ' + NODE_TEST + " --test-name-pattern='" + CARE_NATIVE
                           + "' tests/server.test.ts || status=$?; exit \"$status\""),
    'hermes': ('hermes', '/opt/paios', 'PYTHONPATH=/opt/release-pytest:/opt/hermes /opt/hermes/.venv/bin/python -m pytest -q -p no:cacheprovider tests/hermes/'),
    'executor': ('hermes', workdir('executor'),
                 PHONE_UNITTEST + ' discover -p "' + LISTED['executor']['include'][0] + '"'),
    'realtime-core': ('gateway', workdir('realtime-core'), node_command('realtime-core')),
    'capability-node': ('gateway', workdir('capability-node'), node_command('capability-node')),
    'call-handoff-eval': ('gateway', workdir('call-handoff-eval'), node_command('call-handoff-eval')),
    'contracts': ('hermes', workdir('contracts'), pytest_command('contracts')),
    'deploy-cloud': ('hermes', workdir('deploy-cloud'), pytest_command('deploy-cloud')),
    # Start Python at the product root so capability/packages/secrets.py cannot shadow the standard library.
    'capability-packages': ('hermes', '/opt/paios', PHONE_UNITTEST + ' '
                            + LISTED['capability-packages']['dir'] + '/' + LISTED['capability-packages']['include'][0]),
}
FAILURE_NAMES = [re.compile(p, re.M) for p in (r'^\s*✖ (.+?) \(\d[\d.]*m?s\)$', r'^(?:FAILED|ERROR) (\S+)', r'^(?:FAIL|ERROR): (\S+ \(\S+\))')]


def now():
    return datetime.now(timezone.utc).isoformat()


def clean_env(extra=()):
    return {**{k: v for k, v in os.environ.items() if not k.startswith('PAIOS_')}, **dict(extra)}


def write(path, value):
    atomic_write(path, json.dumps(value, indent=2, ensure_ascii=False) + '\n')


def image_id(ref):
    return subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref], check=True, capture_output=True, text=True).stdout.strip()


def check_space(paths):
    """One observation per current device; aliases use the highest declared floor."""
    devices = {}
    for path, floor in paths:
        path = Path(path).resolve()
        while not path.exists():
            path = path.parent
        device = path.stat().st_dev
        if device not in devices or floor > devices[device][1]:
            devices[device] = (path, floor)
    free = []
    for device, (path, floor) in devices.items():
        available = shutil.disk_usage(path).free
        if available < floor:
            print(f'DISK_GUARD device={device} path={path} free={available} floor={floor}', flush=True)
            raise RuntimeError('DISK_GUARD')
        free.append(available)
    return min(free)


def ensure_builder(builder, env=None):
    env = os.environ if env is None else env
    if subprocess.run(['docker', 'buildx', 'inspect', builder], capture_output=True, env=env, cwd=Path(__file__).parent).returncode:
        command = ['docker', 'buildx', 'create', '--name', builder, '--driver', 'docker-container',
                   '--driver-opt', 'network=host']
        for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'):
            if env.get(key):
                command += ['--driver-opt', 'env.' + key + '=' + env[key]]
        subprocess.run(command, check=True, capture_output=True, env=env, cwd=Path(__file__).parent)


def build_write_paths(builder, env, cwd):
    """Resolve the selected local Engine, running containerd and builder storage, without defaults guesses."""
    import argparse
    import tomllib
    def output(command):
        return subprocess.run(command, cwd=cwd, env=env, check=True, capture_output=True,
                              text=True, timeout=30).stdout
    info = json.loads(output(['docker', 'info', '--format', '{{json .}}']))
    temporary = output([sys.executable, '-c', 'import tempfile; print(tempfile.gettempdir())']).strip()
    client = Path(env.get('DOCKER_CONFIG', str(Path(env['HOME']) / '.docker')))
    paths = [temporary, info['DockerRootDir'], client, env.get('BUILDX_CONFIG', str(client / 'buildx')), Path(cwd) / '.build',
             env.get('PAIOS_HERMES_NATIVE_ROOT', '/srv/paios/hermes-native')]
    paths += [env[key] for key in ('BUILDX_CPU_PROFILE', 'BUILDX_MEM_PROFILE',
                                   'PAIOS_BUILD_RECEIPT') if env.get(key)]
    address = info['Containerd']['Address']
    matched = False
    for pid in output(['pgrep', '-x', 'containerd']).split():
        argv = (Path('/proc') / pid / 'cmdline').read_bytes().rstrip(b'\0').decode().split('\0')
        config = tomllib.loads(output([*argv, 'config', 'dump']))
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument('--root')
        parser.add_argument('--state')
        parser.add_argument('--address', '-a')
        flags, _ = parser.parse_known_args(argv[1:])
        endpoint = flags.address if flags.address is not None else config['grpc']['address']
        if endpoint == address:
            paths += [flags.root if flags.root is not None else config['root'],
                      flags.state if flags.state is not None else config['state']]
            if config.get('temp'):
                paths.append(config['temp'])
            matched = True
    if not matched:
        raise ValueError('BUILD_LOCAL_CONTAINERD_REQUIRED')
    if builder is not None:
        rows = [json.loads(line) for line in output(['docker', 'buildx', 'ls', '--format', '{{json .}}']).splitlines()]
        selected = next(row for row in rows if row['Name'] == builder)
        if selected['Driver'] != 'docker-container':
            raise ValueError('BUILD_LOCAL_CONTAINER_BUILDER_REQUIRED')
        for node in selected['Nodes']:
            if not node['Endpoint'].startswith('unix://'):
                raise ValueError('BUILD_LOCAL_CONTAINER_BUILDER_REQUIRED')
            node_engine = output(['docker', '--host', node['Endpoint'], 'info', '--format', '{{.ID}}']).strip()
            if node_engine != info['ID']:
                raise ValueError('BUILD_BUILDER_ENGINE_MISMATCH')
            name = 'buildx_buildkit_' + node['Name']
            ids = output(['docker', 'container', 'ls', '-aq', '--filter', 'name=^/' + name + '$']).split()
            if ids:
                containers = json.loads(output(['docker', 'container', 'inspect', *ids]))
                paths += [mount['Source'] for container in containers for mount in container['Mounts'] if mount['RW']]
            else:
                volumes = output(['docker', 'volume', 'ls', '-q', '--filter', 'name=^' + name + '_state$']).split()
                if volumes:
                    for volume in json.loads(output(['docker', 'volume', 'inspect', *volumes])):
                        paths.append(volume['Mountpoint'])
                        options = volume.get('Options') or {}
                        if options.get('type') == 'none' and 'bind' in options.get('o', '').split(','):
                            paths.append(options['device'])
                # A new default state volume is created under Engine's already-watched data root.
    return [Path(path) if Path(path).is_absolute() else Path(cwd) / path for path in paths]


def guard_build(command, cwd, env, log, guard_bytes, builder=None, *, write_paths=()):
    """The official build admission used by release, the standalone entry and the kit."""
    cloud = Path(__file__).parent
    builder = builder or env.get('PAIOS_BUILD_BUILDER', 'paios-build')
    additional = [(path, max(guard_bytes, floor)) for path, floor in write_paths]
    def paths(selected):
        return [(path, guard_bytes) for path in build_write_paths(selected, env, cloud)] + additional
    check_space([(cwd, guard_bytes), (log.parent, guard_bytes), *paths(None)])
    ensure_builder(builder, env=env)
    env = {**env, 'PAIOS_BUILD_DISK_GUARDED': '1'}
    return guarded(command, cwd, env, log, guard_bytes, write_paths=paths(builder))


def guarded(command, cwd, env, log, guard_bytes, *, write_paths=()):
    """Run one build step; stop it if free disk falls under the guard. Returns the minimum free bytes seen."""
    paths = [(cwd, guard_bytes), (log.parent, guard_bytes), *write_paths]
    minimum = check_space(paths)
    with log.open('w') as stream:
        # Build inputs keep the modes the images have always had, whatever the operator's umask.
        process = subprocess.Popen(command, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT,
                                   start_new_session=True, preexec_fn=lambda: os.umask(0o022))
        def stop_group(sig):
            try:
                os.killpg(process.pid, sig)
            except ProcessLookupError:
                pass  # The owned group already exited.
        try:
            while process.poll() is None:
                minimum = min(minimum, check_space(paths))
                time.sleep(.5)
            minimum = min(minimum, check_space(paths))
            if process.returncode:
                raise RuntimeError('BUILD_STEP_FAILED: ' + log.name)
        except BaseException:
            try:
                stop_group(signal.SIGINT)
                try:
                    process.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    stop_group(signal.SIGTERM)
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        pass  # SIGKILL below completes the bounded graceful-stop escalation.
            finally:
                # The shell may exit before a signal-resistant descendant; retire the entire owned group.
                stop_group(signal.SIGKILL)
                process.wait()
            raise
    return minimum


def build(config, release):
    release = Path(release)
    state = release / '.release'
    source = release_source.verify(config['repo'], release)
    if shutil.disk_usage(release).free < config.get('build_min_free_bytes', 12_000_000_000):
        raise RuntimeError('BUILD_DISK_PRECHECK')
    tag = 'r-' + source['commit'][:8]
    tags = {role: f'paios-{role}:{tag}' for role in ROLES}
    mirrors = str(config.get('build_mirrors', config['build_public_env'].get('PAIOS_BUILD_MAINLAND_MIRRORS', '0')))
    env = clean_env({**config['build_public_env'], 'DOCKER_BUILDKIT': '1', 'BUILDKIT_PROGRESS': 'plain',
                     'PAIOS_BUILD_COMMIT': source['commit'], 'PAIOS_BUILD_REPO': str(config['repo']),
                     'PAIOS_BUILD_MAINLAND_MIRRORS': mirrors,
                     'PAIOS_HERMES_NATIVE_ROOT': config['native_root'],
                     'PAIOS_BUILD_RECEIPT': str(state / 'image-build.json'),
                     **({'PAIOS_BUILD_BUILDER': config['build_builder']} if config.get('build_builder') else {}),
                     **({'PAIOS_BUILD_PARENTS': config['build_parents']} if config.get('build_parents') else {}),
                     **({'HERMES_SOURCE': config['hermes_source']} if config.get('hermes_source') else {}),
                     **{f'PAIOS_{role.upper()}_IMAGE': tags[role] for role in ROLES}})
    cloud = release / 'deploy/cloud'
    result = {'schema': 'paios.release-build.v1', 'commit': source['commit'], 'started_at': now(), 'tags': tags}
    guard = config.get('disk_guard_bytes', 4_000_000_000)
    result['minimum_free_bytes'] = guard_build(['./build.sh'], cloud, env, state / 'build-sh.log', guard)
    result['native_source'] = os.path.realpath(cloud / '.build/hermes')
    result['images'] = {role: {'tag': tags[role], 'id': image_id(tags[role])} for role in ROLES}
    result['image_build'] = json.loads((state / 'image-build.json').read_text())
    result['finished_at'] = now()
    write(state / 'build.json', result)
    return result


def failure_names(text):
    return sorted({match for pattern in FAILURE_NAMES for match in pattern.findall(text)})


def pytest_cache(image, release, mirrors='0'):
    """Cache native pytest/vision and the candidate's AST compiler; suites run without a network."""
    package = Path(release) / BACKEND.removeprefix('/opt/paios/') / 'phase0/gateway/package.json'
    typescript = json.loads(package.read_text())['devDependencies']['typescript']
    volume = 'paios-release-pytest-' + image.removeprefix('sha256:')[:12] + '-vision-v1-ts-' + typescript
    if subprocess.run(['docker', 'volume', 'inspect', volume], capture_output=True).returncode:
        subprocess.run(['docker', 'volume', 'create', volume], check=True, capture_output=True)
        try:
            net_env = [arg for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy')
                       if os.environ.get(key) for arg in ('-e', key)]
            if mirrors == '1':
                net_env += ['-e', 'UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple',
                            '-e', 'npm_config_registry=https://registry.npmmirror.com']
            subprocess.run(['docker', 'run', '--rm', '--user', '0:0', '-v', volume + ':/target',
                            '-e', 'PAIOS_TEST_TYPESCRIPT=' + typescript, *net_env, '--entrypoint', 'sh', image, '-ec',
                            'uv pip install --python /opt/hermes/.venv/bin/python --target /target pytest==9.1.1 pytest-asyncio==1.3.0 '
                            'numpy==2.2.6 opencv-python-headless==4.12.0.88 && '
                            'npm install --prefix /target --ignore-scripts --no-audit --no-fund "typescript@$PAIOS_TEST_TYPESCRIPT"'],
                           check=True, capture_output=True)
        except subprocess.CalledProcessError:
            subprocess.run(['docker', 'volume', 'rm', volume], check=True, capture_output=True)
            raise
    return volume


@contextmanager
def suite_backend(image):
    """Hermes cross-runtime tests use the shipped gateway source and its native Node dependencies."""
    volume = subprocess.run(['docker', 'volume', 'create'], check=True, capture_output=True, text=True).stdout.strip()
    try:
        subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--user', '0:0',
                        '-v', volume + ':/target', '--entrypoint', 'sh', image, '-ec',
                        'cp -a ' + BACKEND + ' /target/backend'], check=True, capture_output=True)
        yield volume
    finally:
        subprocess.run(['docker', 'volume', 'rm', volume], check=True, capture_output=True)


def release_images(release):
    """The immutable gateway/hermes image IDs for suites: build receipt first, then the running .release/env authority."""
    state = Path(release) / '.release'
    build_path, env_path = state / 'build.json', state / 'env'
    if build_path.is_file():
        data = json.loads(build_path.read_text()).get('images') or {}
        found = {role: data[role].get('id') if isinstance(data.get(role), dict) else None for role in SUITE_ROLES}
    elif env_path.is_file():
        values = {}
        for line in env_path.read_text().splitlines():
            if '=' in line and not line.lstrip().startswith('#'):
                key, value = line.split('=', 1)
                values[key] = value
        found = {role: values.get(release_migrations.image_variable(role)) for role in SUITE_ROLES}
    else:
        raise ValueError('RELEASE_IMAGES_UNKNOWN')
    if any(not isinstance(found[role], str) or not IMAGE_ID.fullmatch(found[role]) for role in SUITE_ROLES):
        raise ValueError('RELEASE_IMAGES_UNKNOWN')
    return found


def baseline(config, current, target, *, model_source):
    """Return current's suite baseline; measure current once if missing, and never compare a release to itself."""
    current, target = Path(current).resolve(), Path(target).resolve()
    if current == target:
        raise ValueError('SUITES_TARGET_IS_CURRENT')
    path = current / '.release/suites.json'
    if not path.exists():
        suites(config, current, None, model_source=model_source)
    return path


def suites(config, release, baseline=None, *, model_source):
    """Run every Linux core suite in its candidate image; any failure name absent from the baseline fails the gate."""
    release = Path(release)
    images = release_images(release)
    previous = json.loads(Path(baseline).read_text())['suites'] if baseline else {}
    result = {'schema': 'paios.release-suites.v1', 'images': dict(images),
              'baseline': str(baseline) if baseline else None, 'started_at': now(), 'suites': {}}
    mirrors = str(config.get('build_mirrors', config.get('build_public_env', {}).get('PAIOS_BUILD_MAINLAND_MIRRORS', '0')))
    pytest_volume = pytest_cache(images['hermes'], release, mirrors)
    for name, (role, workdir, command) in SUITES.items():
        mounts = [arg for path in SUITE_FIXTURES for arg in ('-v', f'{release}/{path}:/opt/paios/{path}:ro')]
        mounts += ['-v', f'{config["repo"]}:/opt/paios/.git:ro', '-v', model_source + ':/opt/models:ro']
        fixture_env = ['-e', 'GIT_CONFIG_COUNT=1', '-e', 'GIT_CONFIG_KEY_0=safe.directory',
                       '-e', 'GIT_CONFIG_VALUE_0=/opt/paios', '-e', 'PAIOS_MODEL_ROOT=/opt/models']
        if name == 'gateway':
            mounts += ['--mount', f'type=volume,src={pytest_volume},dst={workdir}/node_modules/typescript,'
                       'volume-subpath=node_modules/typescript,readonly']
        if role == 'hermes':
            mounts += ['-v', pytest_volume + ':/opt/release-pytest:ro']
        if role == 'hermes':
            fixture_env += [arg for key, value in {
                'PAIOS_NATIVE_SOURCE_TEST_ROOT': '/opt/hermes', 'PAIOS_HERMES_PYTHON': '/opt/hermes/.venv/bin/python',
                'PAIOS_HERMES_REBUILD_DIR': '/opt/hermes', 'PAIOS_NATIVE_TEST_PYTHON': '/opt/hermes/.venv/bin/python',
                'HERMES_NATIVE_SOURCE': '/opt/hermes', 'HERMES_SOURCE': '/opt/hermes',
            }.items() for arg in ('-e', key + '=' + value)]
        if name == 'integration':
            fixture_env += ['-e', 'PAIOS_DEMUX_TOOLCHAIN=/usr/bin']
        if name == 'executor':
            fixture_env += ['-e', 'PAIOS_TEST_CJK_FONT=/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc']
        started = time.time()
        with suite_backend(images['gateway']) if role == 'hermes' else nullcontext(None) as backend:
            if backend:
                mounts += ['--mount', f'type=volume,src={backend},dst={BACKEND},volume-subpath=backend,readonly']
            run = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--user', '10000:10000',
                                  '--memory', config.get('suite_memory', '2g'), '--cpus', str(config.get('suite_cpus', 2)),
                                  '--tmpfs', '/tmp:size=1g,exec',
                                  '--tmpfs', '/opt/paios/.scratch:size=256m,uid=10000,gid=10000,mode=0700,exec',
                                  '-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp', '-e', 'PYTHONDONTWRITEBYTECODE=1',
                                  *fixture_env, *mounts, '-w', workdir, '--entrypoint', 'bash', images[role], '-O', 'extglob', '-c', command],
                                 capture_output=True, text=True)
        log = run.stdout + run.stderr
        (release / f'.release/suite-{name}.log').write_text(log)
        failures = failure_names(log)
        known = set(previous.get(name, {}).get('failures', []))
        origin = {'native-gateway': 'gateway', 'native-integration': 'integration'}.get(name)
        if origin:
            known.update(previous.get(origin, {}).get('failures', []))
        result['suites'][name] = {'exit': run.returncode, 'seconds': round(time.time() - started, 1), 'failures': failures,
                                  'new_failures': sorted(set(failures) - known),
                                  # A nonzero exit without a parsed name is still a failure, never a pass.
                                  'unexplained_failure': bool(run.returncode and not failures)}
    result['passed'] = not any(s['new_failures'] or s['unexplained_failure'] for s in result['suites'].values())
    result['finished_at'] = now()
    write(release / '.release/suites.json', result)
    return result


def newest_snapshot(settings):
    found = [p for key in ('incoming', 'accepted') for p in Path(settings[key]).glob('snapshot-*.age') if not p.is_symlink()]
    if not found:
        raise ValueError('NO_STAGING_SNAPSHOT')
    return max(found, key=lambda p: p.name)


def accept(release, staging_receipt=None):
    """The single promotion record: one commit, one image set, every gate on that same set."""
    state = Path(release) / '.release'
    build_result = json.loads((state / 'build.json').read_text())
    suite_result = json.loads((state / 'suites.json').read_text())
    images = {role: image['id'] for role, image in build_result['images'].items()}
    if not suite_result['passed'] or (staging_receipt is not None and not staging_receipt.get('regression_passed')):
        raise ValueError('GATE_FAILED')
    if suite_result['images'] != {k: images[k] for k in ('gateway', 'hermes')} or (
            staging_receipt is not None and any(staging_receipt['candidate_images'][role] != images[role]
                                                for role in ('gateway', 'hermes', 'workshop'))):
        raise ValueError('CANDIDATE_DRIFT: staged or tested images differ from the build')
    accepted = {'schema': 'paios.release-accepted.v1', 'commit': build_result['commit'], 'images': images,
                'staged_images': staging_receipt['candidate_images'] if staging_receipt is not None else None,
                'snapshot': staging_receipt['snapshot'] if staging_receipt is not None else None,
                'raw_media_verified': staging_receipt.get('window_hours') == 48 if staging_receipt is not None else False,
                'accepted_at': now()}
    if staging_receipt is None:
        accepted['stage'] = {'kind': 'local-suites'}
    write(state / 'accepted.json', accepted)
    return accepted


if __name__ == '__main__':
    # build.sh has already parsed its arguments and loaded any explicit single-host environment.
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('script')
    parser.add_argument('--builder', required=True)
    arguments, rest = parser.parse_known_args()
    log = Path('.build/build-guard.log')
    log.parent.mkdir(exist_ok=True)
    guard_build(['sh', arguments.script, '--builder', arguments.builder, *rest], Path.cwd(),
                os.environ.copy(), log,
                int(os.environ.get('PAIOS_BUILD_GUARD_BYTES', '4000000000')), arguments.builder)
