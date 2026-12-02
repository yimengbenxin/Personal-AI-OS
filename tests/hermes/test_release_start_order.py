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
@pytest.mark.parametrize('send_after_native', [False, True])
def test_release_start_brings_up_the_authority_before_the_service_that_needs_it(tmp_path, monkeypatch, hermes_first, send_after_native):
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
    (build / 'production.json').write_text('{}')  # historical config has no records-writer contract
    if send_after_native:
        (build.parent / 'release-hooks.json').write_text(json.dumps({'send_consents_after_native': True}))
    receipt = {}
    release.start(host, tmp_path, run, receipt)
    assert receipt['native_ready']['official_native_ready'] and receipt['core_postcheck']['passed']
    order = [next(name for name in ('gateway', 'hermes') if name in call)
             for call in calls if call[0] == 'up' and ({'gateway', 'hermes'} & set(call))]
    assert order[:2] == (['hermes', 'gateway'] if hermes_first else ['gateway', 'hermes'])
    migrations = [(index, call) for index, call in enumerate(calls) if 'mac-product-provision.ts' in ' '.join(call)]
    assert len(migrations) == (2 if send_after_native else 1)
    assert ('migrate-offline' if send_after_native else 'migrate') in migrations[0][1]
    if send_after_native:
        assert 'send-consents' in migrations[1][1]
        assert migrations[1][0] > next(index for index, call in enumerate(calls) if call[0] == 'up' and 'hermes' in call)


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
    (cloud / 'release-contract.json').write_text(json.dumps({'required_capability_packages': required}))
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
