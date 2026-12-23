"""The shared release start (switch and manual rollback) follows each release's own Gateway/Hermes dependency."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import release_checks


def compose_services(hermes_first):
    services = yaml.safe_load((ROOT / 'deploy/cloud/compose.yaml').read_text())['services']
    if hermes_first:
        # The pre-authority graph: Gateway waited for a healthy Hermes, Hermes needed nothing from Gateway.
        services = copy.deepcopy(services)
        services['hermes'].pop('depends_on', None)
        services['gateway'].setdefault('depends_on', {})['hermes'] = {'condition': 'service_healthy'}
        services.pop('task-watchdog')
    return services


def stack(services):
    """Containers become healthy only once everything they need at runtime is healthy (no Compose ordering)."""
    started, calls = set(), []
    needs = {name: set(service.get('depends_on', {})) & {'gateway', 'hermes'} for name, service in services.items()}

    def healthy(name):
        return name in started and all(healthy(dep) for dep in needs.get(name, ()))

    def run(args, **options):
        calls.append(args)
        if args[0] == 'up':
            names = [arg for arg in args if not arg.startswith('-')][1:]
            started.update(names)
            if '--wait' in args and not all(healthy(name) for name in names if name in ('gateway', 'hermes')):
                raise subprocess.CalledProcessError(1, args, 'dependency failed to start: wait timed out')
        elif args[0] == 'exec':
            if not healthy(args[2]):
                raise subprocess.CalledProcessError(1, args)
        elif args[0] == 'run' and 'node' in args and '--input-type=module' in args:
            return SimpleNamespace(stdout=json.dumps({'official_native_ready': healthy('hermes')}) + '\n')
        return SimpleNamespace(stdout='')
    return run, healthy, calls


@pytest.mark.parametrize('hermes_first', [False, True])
@pytest.mark.parametrize('migrate', [False, True])
def test_release_start_brings_up_the_authority_before_the_service_that_needs_it(tmp_path, monkeypatch, hermes_first, migrate):
    services = compose_services(hermes_first)
    run, healthy, calls = stack(services)
    monkeypatch.setattr(release_checks.time, 'sleep', lambda seconds: None)
    monkeypatch.setattr(release_checks, 'postcheck',
                        lambda run, suffix, **kwargs: {'passed': healthy('gateway') and healthy('hermes')})
    monkeypatch.setattr(release_checks, 'task_watchdog', lambda *args: {'passed': True})
    host = SimpleNamespace(suffix='', stage='staging', config={'profiles': []},
                           definition=lambda target: {'services': services})
    build = tmp_path / 'deploy/cloud/.build'
    build.mkdir(parents=True)
    (build.parent / 'release-contract.json').write_text(
        json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']}))
    (build / 'production.json').write_text('{}')  # historical config has no records-writer contract
    receipt = {}
    if migrate:
        release.start(host, tmp_path, run, receipt, migrate=True)
    else:
        release.start(host, tmp_path, run, receipt)
    assert receipt['native_ready']['official_native_ready'] and receipt['core_postcheck']['passed']
    order = [next(name for name in ('gateway', 'hermes') if name in call)
             for call in calls if call[0] == 'up' and ({'gateway', 'hermes'} & set(call))]
    assert order[:2] == (['hermes', 'gateway'] if hermes_first else ['gateway', 'hermes'])
    migrations = [(index, call) for index, call in enumerate(calls) if 'mac-product-provision.ts' in ' '.join(call)]
    if not migrate:
        assert migrations == []
        assert receipt['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}
        return
    assert len(migrations) == 1
    assert 'migrate' in migrations[0][1]


def test_only_forward_switch_runs_migration_unit_while_rollback_and_switch_failure_restart_skip(tmp_path, monkeypatch):
    from watchdog_platform import point
    host = release.Host({'root': str(tmp_path), 'stage': 'production', 'project': 'fixture', 'profiles': ['production']})
    host.state = tmp_path / 'state'
    host.state.mkdir()
    roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    images = {role: 'sha256:' + str(i) * 64 for i, role in enumerate(('gateway', 'hermes', 'workshop', 'watchdog'), 1)}
    old, cand = host.releases / 'old', host.releases / 'cand'
    for target in (old, cand):
        (target / '.release').mkdir(parents=True)
        (target / '.release/env').write_text('')
        build = target / 'deploy/cloud/.build'
        build.mkdir(parents=True)
        (build / 'production.json').write_text('{}')
        (build.parent / 'release-contract.json').write_text(json.dumps({'service_roles': roles}))
    release.release_build.write(cand / '.release/accepted.json', {'commit': 'a' * 40, 'images': images})
    point(tmp_path, 'current', old)
    definition = {'services': {
        'postgres': {'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'u', 'POSTGRES_DB': 'd'}},
        'gateway': {'image': images['gateway']},
        'hermes': {'image': images['hermes'], 'depends_on': {'gateway': {}}},
        'workshop': {'image': images['workshop']},
        'workshop-link': {'image': images['workshop']},
    }}
    calls, fail_postcheck = [], [False]

    def runner(target):
        def run(args, **options):
            calls.append((target.name, args))
            if 'mac-product-provision.ts' in ' '.join(args):
                return SimpleNamespace(stdout=json.dumps({'step': 'migrate'}).encode())
            return SimpleNamespace(stdout=b'')
        return run

    monkeypatch.setattr(host, 'definition', lambda target: definition)
    monkeypatch.setattr(host, 'runner', runner)
    monkeypatch.setattr(release.release_build, 'image_id', lambda image: image)
    monkeypatch.setattr(release.release_compose, 'image_id', lambda image: image)
    monkeypatch.setattr(release, 'candidate_env', lambda *a: None)
    monkeypatch.setattr(release, 'render', lambda *a: None)
    monkeypatch.setattr(release, 'front', lambda *a: {'changed': False})
    monkeypatch.setattr(release, 'watchdog_record', lambda *a: None)
    monkeypatch.setattr(release_checks, 'drain', lambda *a, **k: {'passed': True})
    monkeypatch.setattr(release_checks, 'wait_health', lambda *a: {'gateway_healthy': True})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *a: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'postcheck', lambda run, suffix, **k: {'passed': not (fail_postcheck[0] and not k.get('core_only'))})

    def provision(target_name=None):
        return [(i, name, args) for i, (name, args) in enumerate(calls)
                if 'mac-product-provision.ts' in ' '.join(args) and (target_name is None or name == target_name)]

    # 1. Forward switch runs the migration unit once before services.
    with (tmp_path / 'lock').open('a') as lock:
        switched = release.switch(host, cand, lock)
    cand_migrations = provision('cand')
    assert len(cand_migrations) == 1
    assert 'migrate' in cand_migrations[0][2]
    hermes_up = next(i for i, (n, a) in enumerate(calls) if n == 'cand' and a[0] == 'up' and 'hermes' in a)
    assert cand_migrations[0][0] < hermes_up
    assert switched['migration'] == {'step': 'migrate'}

    # 2. Manual rollback skips migration and records the skip.
    calls.clear()
    rolled = release.rollback(host, 'manual')
    assert host.release('current') == old and provision() == []
    assert any(n == 'old' and a[0] == 'up' and 'hermes' in a for n, a in calls)
    assert rolled['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}

    # 3. Post-flip switch failure triggers immediate rollback without running migration on old.
    calls.clear()
    before = set((cand / '.release').glob('switch-*.json'))
    fail_postcheck[0] = True
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='POSTCHECK_FAILED'):
        release.switch(host, cand, lock)
    assert host.release('current') == old and len(provision('cand')) == 1 and provision('old') == []
    (failed_post,) = set((cand / '.release').glob('switch-*.json')) - before
    assert json.loads(failed_post.read_text())['immediate_rollback']['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}

    # 4. Pre-flip switch failure restarts old without running either migration part and records the skip.
    calls.clear()
    before = set((cand / '.release').glob('switch-*.json'))
    fail_postcheck[0] = False
    monkeypatch.setattr(release, 'stop_writers', lambda *a: (_ for _ in ()).throw(RuntimeError('STOP_INTERRUPTED')))
    with (tmp_path / 'lock').open('a') as lock, pytest.raises(RuntimeError, match='STOP_INTERRUPTED'):
        release.switch(host, cand, lock)
    assert host.release('current') == old and provision() == []
    assert any(n == 'old' and a[0] == 'up' and 'hermes' in a for n, a in calls)
    (failed_pre,) = set((cand / '.release').glob('switch-*.json')) - before
    assert json.loads(failed_pre.read_text())['restart']['migration'] == {'skipped': 'NOT_FORWARD_SWITCH'}


def test_monitor_must_be_isolated_and_pass_its_live_authorization_check(tmp_path, monkeypatch):
    services = compose_services(False)
    monitor = services['task-watchdog']
    assert monitor['user'] == '10002:10002'
    assert monitor['read_only'] and monitor['cap_drop'] == ['ALL']
    assert all('/run/secrets' not in mount and 'docker.sock' not in mount for mount in monitor['volumes'])
    run, _, calls = stack(services)
    monkeypatch.setattr(release_checks, 'wait_health', lambda *args: {})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *args: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'postcheck', lambda *args, **kwargs: {'passed': True})
    monkeypatch.setattr(release_checks, 'task_watchdog', lambda *args: {'passed': False})
    host = SimpleNamespace(suffix='', stage='staging', config={'profiles': []},
                           definition=lambda target: {'services': services})
    build = tmp_path / 'deploy/cloud/.build'
    build.mkdir(parents=True)
    (build.parent / 'release-contract.json').write_text(
        json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']}))
    (build / 'production.json').write_text('{}')
    with pytest.raises(RuntimeError, match='TASK_WATCHDOG_CHECK_FAILED'):
        release.start(host, tmp_path, run, {})
    assert any(call[0] == 'run' and 'task-watchdog-token' in call for call in calls)
    assert any(call[0] == 'up' and 'task-watchdog' in call for call in calls)


@pytest.mark.parametrize('registered', [False, True])
def test_release_start_requires_registered_capabilities(tmp_path, monkeypatch, registered):
    services = compose_services(False)
    run, _, calls = stack(services)
    monkeypatch.setattr(release_checks, 'wait_health', lambda *args: {})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *args: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'capabilities', lambda *args: {'passed': registered})
    monkeypatch.setattr(release_checks, 'postcheck', lambda *args, **kwargs: {'passed': True})
    monkeypatch.setattr(release_checks, 'task_watchdog', lambda *args: {'passed': True})
    host = SimpleNamespace(suffix='', stage='staging', config={'profiles': []},
                           definition=lambda target: {'services': services})
    cloud = tmp_path / 'deploy/cloud'
    (cloud / '.build').mkdir(parents=True)
    required = ['messaging', 'phone', 'wechat-mac', 'owner-mac', 'ts-delivery', 'yimi']
    roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    (cloud / 'release-contract.json').write_text(json.dumps({'required_capability_packages': required, 'service_roles': roles}))
    (cloud / '.build/production.json').write_text(json.dumps({'session_folding': False, 'desktop': {'enabled': True},
        'capability_packages': {'enabled': required, 'gateway': required}}))
    if registered:
        release.start(host, tmp_path, run, {})
    else:
        with pytest.raises(RuntimeError, match='CAPABILITY_REGISTRATION_CHECK_FAILED'):
            release.start(host, tmp_path, run, {})
    assert any(call[0] == 'up' and 'workshop' in call for call in calls) is registered


def test_capability_gate_requires_the_container_python_path(tmp_path):
    library = tmp_path / 'library'
    sdk = library / 'capability/sdk/python'
    gateway = library / 'integrations/hermes'
    sdk.mkdir(parents=True)
    gateway.mkdir(parents=True)
    (sdk / '__init__.py').write_text('yimi_receipt = object()\n')
    manifest = json.loads((Path(__file__).parents[2] / 'capability/packages/ts-delivery/plugin.json').read_text())
    tools = ['mcp__platform_ts__' + name for name in manifest['extensions']['ai.yimi.capability']['tools']]
    (gateway / 'yimi_gateway.py').write_text(
        "class Gateway:\n def __init__(self, settings): pass\n"
        f" def rpc(self, name): return {{'tools': {tools!r}}}\n")
    packages = tmp_path / 'packages/ts-delivery'
    packages.mkdir(parents=True)
    (packages / 'plugin.json').write_text(json.dumps(manifest))
    home = tmp_path / 'home'
    scoped = ('yimi-guest', 'yimi-uncertain', 'yimi-care', 'yimi-build')
    image_init = tmp_path / 'hermes-init.py'
    image_init.write_text(f'SCOPED_PROFILES = {scoped!r}\n')
    image_config = tmp_path / 'hermes-product-config.yaml'
    image_config.write_text(json.dumps({'memory': {'provider': 'personal_aios/memory'}}))
    profiles = [('default', home)] + [(name, home / 'profiles' / name) for name in scoped]
    for profile, directory in profiles:
        directory.mkdir(parents=True, exist_ok=True)
        config = {'plugins': {'enabled': ['personal_aios', 'yimi-gateway'], 'entries': {'yimi-gateway': {'settings': {'profile': profile}}}},
                  'memory': {'provider': 'personal_aios/memory'},
                  'tools': {'tool_search': {'enabled': 'on', 'listing': 'off'}
                            if profile in ('default', 'yimi-build') else {'enabled': 'off'}},
                  'personal_aios': {'capability_registry': True, 'capability_tools': tools},
                  'mcp_servers': {'platform_ts': {}},
                  'platform_toolsets': {'api_server': ['platform_ts']}}
        (directory / 'config.yaml').write_text(json.dumps(config))
    yaml_path = str(Path(yaml.__file__).parent.parent)
    env = {'HERMES_HOME': str(home), 'HERMES_DASHBOARD': '0', 'PYTHONPATH': os.pathsep.join((str(library), yaml_path))}

    def run(args, **_):
        container_env = dict(env)
        if '--env' in args:
            key, value = args[args.index('--env') + 1].split('=', 1)
            container_env[key] = value
        code = (args[args.index('-c') + 1].replace('/opt/paios/capability/packages', str(packages.parent))
                .replace('/opt/paios/hermes-init.py', str(image_init))
                .replace('/opt/paios/hermes-product-config.yaml', str(image_config)))
        return subprocess.run([sys.executable, '-c', code, args[-1]], cwd=tmp_path, env=container_env,
                              check=True, capture_output=True, text=True)

    assert release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
    for directory, field in [(home, 'listing'), (home, 'enabled'), (home / 'profiles/yimi-care', 'enabled')]:
        path = directory / 'config.yaml'
        original = path.read_text()
        config = json.loads(original)
        config['tools']['tool_search'][field] = 'auto'
        path.write_text(json.dumps(config))
        assert not release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
        path.write_text(original)
    for directory in (home, home / 'profiles/yimi-build'):
        path = directory / 'config.yaml'
        config = json.loads(path.read_text())
        config['personal_aios']['capability_tools'] = ['mcp__platform_ts__paios_capability_registry']
        path.write_text(json.dumps(config))
        assert not release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
        config['personal_aios']['capability_tools'] = tools
        path.write_text(json.dumps(config))
    for directory in (home, home / 'profiles/yimi-guest', home / 'profiles/yimi-build'):
        path = directory / 'config.yaml'
        config = json.loads(path.read_text())
        config['plugins']['enabled'].remove('personal_aios')
        path.write_text(json.dumps(config))
        assert not release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
        config['plugins']['enabled'].append('personal_aios')
        config['memory']['provider'] = 'other'
        path.write_text(json.dumps(config))
        assert not release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
        config['memory']['provider'] = 'personal_aios/memory'
        path.write_text(json.dumps(config))
    path = home / 'profiles/yimi-guest/config.yaml'
    config = json.loads(path.read_text())
    config['plugins']['entries']['yimi-gateway']['settings']['profile'] = 'other'
    path.write_text(json.dumps(config))
    assert not release_checks.capabilities(run, ['ts-delivery', 'yimi'])['passed']
    env['PYTHONPATH'] = yaml_path
    with pytest.raises(subprocess.CalledProcessError):
        release_checks.capabilities(run, ['ts-delivery', 'yimi'])
