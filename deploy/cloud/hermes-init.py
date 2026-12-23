"""Compose the cloud product with owner transport, runtime state and deployment paths."""
import copy
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

import yaml
from dotenv import dotenv_values, unset_key

SECRETS = Path('/run/secrets')
ACCESS = Path('/run/workshop-access')
NATIVE_SCOPE = Path('/opt/paios/capability/contracts/native-tool-scope.v1.json')
if not NATIVE_SCOPE.exists():
    NATIVE_SCOPE = Path(__file__).resolve().parents[2] / 'capability/contracts/native-tool-scope.v1.json'


# Imported homes retain runtime choices. Model transport belongs to the settings authority.
RUNTIME_KEYS = ('_config_version', 'command_allowlist', 'known_plugin_toolsets',
                'known_builtin_toolsets', 'tool_gateway_declined_tools', 'timezone')
SCOPED_PROFILES = ('yimi-guest', 'yimi-uncertain', 'yimi-care', 'yimi-build')


def owner_defaults(defaults, existing):
    """Owner values win; product fills only missing native policy settings."""
    if not isinstance(defaults, dict) or not isinstance(existing, dict):
        raise ValueError('HERMES_CONFIG_MAPPING_REQUIRED')
    result = copy.deepcopy(defaults)
    for key, value in existing.items():
        result[key] = (owner_defaults(result[key], value)
            if isinstance(result.get(key), dict) and isinstance(value, dict) else copy.deepcopy(value))
    return result


def compose_config(product, existing, *, preserve_owner=False):
    if preserve_owner:
        return owner_defaults(product, existing)
    config = copy.deepcopy(product)
    config.setdefault('memory', {}).update(memory_enabled=False, user_profile_enabled=False)
    for field in RUNTIME_KEYS:
        if field in existing:
            config[field] = copy.deepcopy(existing[field])
    for section, names in {
        'approvals': ('timeout', 'smart_policy', 'denial_breaker_threshold', 'deny',
                      'mcp_reload_confirm', 'destructive_slash_confirm'),
        'monitoring': ('install_id',), 'security': ('acked_advisories',), 'onboarding': ('seen',),
    }.items():
        for field in names:
            if field in existing.get(section, {}):
                config.setdefault(section, {})[field] = copy.deepcopy(existing[section][field])
    return config


def model_transport_policy():
    root = Path(os.environ.get('PAIOS_APP_ROOT', Path(__file__).parents[2]))
    spec = importlib.util.spec_from_file_location('model_transport',
        root / 'integrations/hermes/personal_aios/model_transport.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return root, module


def transport(config, path, *, preserve_owner=False):
    root, module = model_transport_policy()
    result = module.projected_config(config, path)
    if not preserve_owner:
        return result
    fields = set(json.loads((root / 'integrations/hermes/personal_aios/model-settings-projection-fields.json').read_text()))

    def route(previous, selected):
        # Remove every old selector BEFORE combining native policy and authoritative route.
        policy = {key: value for key, value in previous.items() if key not in fields}
        combined = owner_defaults(selected, policy)
        combined.update({key: copy.deepcopy(value) for key, value in selected.items() if key in fields})
        if not selected and fields.intersection(previous):
            combined['enabled'] = False
        return combined

    for section in ('delegation', 'cron'):
        previous = config.get(section, {})
        if section == 'delegation':
            previous = {key: value for key, value in previous.items() if key != 'backend'}
        result[section] = route(previous, result.get(section, {}))
    previous, selected = config.get('auxiliary', {}), result.get('auxiliary', {})
    result['auxiliary'] = owner_defaults(selected, previous)
    for role in previous.keys() | selected.keys():
        old, new = previous.get(role, {}), selected.get(role, {})
        if isinstance(old, dict) and isinstance(new, dict):
            result['auxiliary'][role] = route(old, new)
    previous, selected = config.get('workshop', {}), result.get('workshop', {})
    result['workshop'] = owner_defaults(selected, previous)
    if 'repair' in previous or 'repair' in selected:
        result['workshop']['repair'] = route(previous.get('repair', {}), selected.get('repair', {}))
    result['secrets'] = {**copy.deepcopy(config.get('secrets', {})), **result['secrets']}
    from hermes_cli.runtime_provider import validate_agent_route_contexts
    validate_agent_route_contexts(result)
    return result


# N15's Mac start exported these key_env names from these owner key files (its only credential owner).
LEGACY_MAC_KEY_FILES = {'PAIOS_DEEPSEEK_API_KEY': 'deepseek.key', 'PAIOS_SILICONFLOW_API_KEY': 'siliconflow.key'}


def legacy_mac_credential_prover(runtime, projection_path):
    """Prove an existing key_env and the authority's key name hold the same key, in memory only."""
    import hmac
    _, module = model_transport_policy()
    projection = module.read_projection(projection_path)
    handles = {binding['name']: binding['handle'] for binding in projection['credentials']}

    def prove(existing_name, proposed_name):
        source = LEGACY_MAC_KEY_FILES.get(existing_name)
        if source is None or proposed_name not in handles:
            return False
        actual = (Path(runtime) / 'secrets' / source).read_text().strip()
        return hmac.compare_digest(actual.encode(), module.credential(projection, handles[proposed_name]).encode())
    return prove


def resolved_routes(config, tasks=()):
    """Every route the locked Hermes runs for config, by its own resolvers in a private home; credentials as names."""
    route_module = Path(__file__).with_name('hermes_routes.py')
    spec = importlib.util.spec_from_file_location('hermes_routes', route_module)
    routes = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(routes)
    names = set()

    def collect(value):
        if isinstance(value, dict):
            names.update(item for key, item in value.items() if key in {'key_env', 'api_key_env'} and isinstance(item, str))
            for item in value.values():
                collect(item)
        elif isinstance(value, list):
            for item in value:
                collect(item)
    collect(config)
    with tempfile.TemporaryDirectory(prefix='paios-routes-') as home:
        # The secret source is not a route; the private home keeps the owner's own home and keys out of reach.
        (Path(home) / 'config.yaml').write_text(yaml.safe_dump({key: value for key, value in config.items() if key != 'secrets'}))
        environment = {'PATH': os.environ.get('PATH', ''), 'PYTHONPATH': os.environ.get('PYTHONPATH', ''),
                       'HOME': home, 'HERMES_HOME': home, 'LANG': 'en_US.UTF-8', 'PYTHONDONTWRITEBYTECODE': '1',
                       **{name: routes.ROUTE_KEY_PREFIX + name for name in names}}
        result = subprocess.run([sys.executable, str(route_module), *sorted(tasks)], env=environment, capture_output=True, text=True,
                                timeout=120)
    if result.returncode:
        raise ValueError('MODEL_SETTINGS_CONTINUITY_ROUTE_UNRESOLVED: ' + (result.stderr.strip().splitlines() or [''])[-1][:200])
    return json.loads(result.stdout)


def require_mac_model_continuity(existing, selected, prove_credential=None):
    """A fresh home takes the approved authority values; an owner home must prove routes and credentials equal."""
    root, module = model_transport_policy()
    identity = selected['model_settings']
    managed = existing.get('model_settings')
    if isinstance(managed, dict) and managed:
        if any(managed.get(key) != identity[key] for key in ('environment_id', 'profile', 'group')):
            raise ValueError('MODEL_SETTINGS_CONTINUITY_IDENTITY_MISMATCH')
        if type(managed.get('revision')) is not int or not 0 <= managed['revision'] <= identity['revision']:
            raise ValueError('MODEL_SETTINGS_CONTINUITY_STALE_PROJECTION')
        return
    if not module.TRANSPORT_FIELDS.intersection(existing):
        return
    if not isinstance(existing.get('model'), dict) or not existing['model'].get('default'):
        raise ValueError('MODEL_SETTINGS_CONTINUITY_ACTUAL_IMPORT_REQUIRED: capture actual model configuration before startup')

    def inline_credentials(value):
        if isinstance(value, dict):
            return any(key in {'api_key', 'key_cmd'} or inline_credentials(item) for key, item in value.items())
        return isinstance(value, list) and any(inline_credentials(item) for item in value)

    def safe_value(value, field):
        if field not in {'model', 'base_url', 'api_mode'} or not isinstance(value, str):
            return '<not displayed>' if value is not missing else '<none>'
        if field == 'base_url':
            from urllib.parse import urlsplit, urlunsplit
            url = urlsplit(value)
            return urlunsplit((url.scheme, url.netloc.rsplit('@', 1)[-1], url.path, '', ''))
        return value

    # Routes, not formats: both sides go through the locked Hermes's own resolution before they are compared.
    differences, credentials, missing = [], set(), object()
    # Auxiliary requests may carry the provider-level body fields named there,
    # exactly as the provider entry the request goes to declares them. Nothing else is ever accepted.
    approval = json.loads((root / 'deploy/mac-product/model-settings-mac-approval.json').read_text())['difference']
    projected_providers = module.read_projection(selected['secrets']['personal_aios']['projection'])['config'].get('providers', {})

    def approved(path, actual, proposed):
        role, _, rest = path.partition('/')
        field = rest.removeprefix('parameters/')
        if not (role.startswith(approval['roles'] + '.') and rest == 'parameters/' + field and field in approval['fields']
                and actual is missing and isinstance(after.get(role), dict)):
            return False
        bodies = [entry.get('extra_body') or {} for entry in projected_providers.values()
                  if isinstance(entry, dict) and str(entry.get('api', '')).rstrip('/') == after[role].get('base_url')]
        return len(bodies) == 1 and field in bodies[0] and bodies[0][field] == proposed
    def compare(actual, proposed, path):
        if path.endswith('/credential') and isinstance(actual, str) and isinstance(proposed, str):
            if actual != proposed:
                credentials.add((path, actual, proposed))
        elif isinstance(actual, dict) and isinstance(proposed, dict):
            for key in sorted(actual.keys() | proposed.keys()):
                compare(actual.get(key, missing), proposed.get(key, missing), path + '/' + key)
        elif isinstance(actual, list) and isinstance(proposed, list) and len(actual) == len(proposed):
            for index, (old, new) in enumerate(zip(actual, proposed)):
                compare(old, new, path + '/' + str(index))
        elif actual != proposed and not approved(path, actual, proposed):
            field = path.rsplit('/', 1)[-1]
            differences.append({'path': path, 'actual': safe_value(actual, field), 'proposed': safe_value(proposed, field)})
    # Both sides resolve the same auxiliary tasks: one the other side names explicitly runs as "auto" on this side.
    tasks = {task for config in (existing, selected) for task, value in (config.get('auxiliary') or {}).items()
             if isinstance(value, dict)}
    before, after = resolved_routes(existing, tasks), resolved_routes(selected, tasks)
    for role in sorted(before.keys() | after.keys()):
        compare(before.get(role, missing), after.get(role, missing), role)
    if differences:
        raise ValueError('MODEL_SETTINGS_CONTINUITY_DIFFERENCE: ' + json.dumps(differences, ensure_ascii=False))
    transport = [{key: config[key] for key in module.TRANSPORT_FIELDS if key in config} for config in (existing, selected)]
    if any(inline_credentials(value) for value in transport) or credentials and prove_credential is None:
        raise ValueError('MODEL_SETTINGS_CONTINUITY_CREDENTIAL_PROOF_REQUIRED: controlled actual import must bind credential mappings')
    unproven = sorted({path for path, actual, proposed in credentials if not prove_credential(actual, proposed)})
    if unproven:
        raise ValueError('MODEL_SETTINGS_CONTINUITY_CREDENTIAL_MISMATCH: ' + json.dumps(unproven))


def sync_config_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace_config_bytes(path, content, *, expected=None, check_current=False):
    """Strict same-filesystem replacement; caller has stopped configuration writers."""
    target = path.resolve()
    fd, temporary = tempfile.mkstemp(prefix='.' + target.name + '.', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        if check_current and (target.read_bytes() if target.exists() else None) != expected:
            raise ValueError('HERMES_CONFIG_CHANGED')
        os.replace(temporary, target)
        sync_config_directory(target.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def persist_mac_config(path, rendered, original):
    """Save exact protected preimage and CAS postimage before replacing the owner config."""
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError('HERMES_CONFIG_CHANGED')
    if original == rendered:
        return None
    saved = None
    if original is not None:
        backups = path.parent / 'backups/config'
        backups.mkdir(mode=0o700, parents=True, exist_ok=True)
        backups.chmod(0o700)
        saved = Path(tempfile.mkdtemp(prefix='mac-model-settings.', dir=backups))
        replace_config_bytes(saved / 'before.yaml', original)
        replace_config_bytes(saved / 'after.yaml', rendered)
        replace_config_bytes(saved / 'target.json', json.dumps(str(path.resolve())).encode())
        for directory in (saved, backups, backups.parent, path.parent):
            sync_config_directory(directory)
    replace_config_bytes(path, rendered, expected=original, check_current=True)
    return saved


def restore_mac_config(path, saved):
    """Explicit stopped-writer recovery; a later owner edit or model activation refuses."""
    if json.loads((saved / 'target.json').read_text()) != str(path.resolve()):
        raise ValueError('HERMES_CONFIG_RESTORE_TARGET_MISMATCH')
    before, after = (saved / 'before.yaml').read_bytes(), (saved / 'after.yaml').read_bytes()
    replace_config_bytes(path, before, expected=after, check_current=True)


def seed_config(home, product_config):
    config_file = home / 'config.yaml'
    if config_file.exists() and config_file.stat().st_size:
        return
    home.mkdir(parents=True, exist_ok=True)
    config_file.write_bytes(product_config.read_bytes())
    config_file.chmod(0o600)


def bind_image_path(path, target):
    if path.is_symlink():
        if path.resolve() == target.resolve():
            return
        path.unlink()
    elif path.exists():
        backups = path.parent / 'backups'
        backups.mkdir(exist_ok=True)
        os.chown(backups, 10000, 10000)
        path.rename(backups / f'{path.name}.cloud-import-{time.time_ns()}')
    path.symlink_to(target, target_is_directory=target.is_dir())


def agentbay_phone(home, integration, provider):
    if not ((SECRETS / 'agentbay.key').is_file() and (SECRETS / 'agentbay.key').read_text().strip()
            and os.environ.get('PAIOS_AGENTBAY_IMAGE')):
        return None
    executor = integration.parents[1] / 'connectors/phone_executor'
    return {'command': '/opt/paios-phone/bin/python',
        'args': [str(executor / 'server.py')], 'cwd': str(executor), 'env': {
            'PAIOS_PHONE_PROVIDER': provider, 'PAIOS_AGENTBAY_IMAGE': os.environ['PAIOS_AGENTBAY_IMAGE'],
            'PAIOS_AGENTBAY_KEY_FILE': str(SECRETS / 'agentbay.key'),
            'PAIOS_AGENTBAY_ADBKEY': str(SECRETS / 'agentbay.adbkey'),
            'PAIOS_MOBILERUN_CONFIG': str(executor / 'mobilerun-config.example.yaml'),
            'PAIOS_AGENTBAY_STATE': str(home / 'agentbay-session.json'),
            'PAIOS_AGENTBAY_CONTEXT_PREFIX': os.environ.get('PAIOS_AGENTBAY_CONTEXT_PREFIX', 'paios-app-'),
            'PAIOS_ERRAND_SPOOL': '/var/lib/paios/state/errands'}, 'timeout': 660}


def mac_android_phone(home, integration, provider):
    executor = integration.parents[1] / 'connectors/phone_executor'
    return {'command': '/opt/paios-phone/bin/python',
        'args': [str(executor / 'server.py')], 'cwd': str(executor), 'env': {
            'PAIOS_PHONE_PROVIDER': provider, 'PAIOS_INTEGRATION_PORT': os.environ['PAIOS_INTEGRATION_PORT'],
            'PAIOS_MOBILERUN_CONFIG': str(executor / 'mobilerun-config.example.yaml'),
            'PAIOS_ERRAND_SPOOL': '/var/lib/paios/state/errands'}, 'timeout': 660}


PHONE_PROVIDERS = {'agentbay': agentbay_phone, 'mac-android': mac_android_phone,
                   'off': lambda home, integration, provider: None}


def payment_environment():
    return {'PAIOS_PAYMENT_URL': f"http://127.0.0.1:{os.environ['PAIOS_INTEGRATION_PORT']}",
            'PAIOS_PAYMENT_KEY_FILE': str(SECRETS / 'payment-executor.key')}


def phone_runtime(home, integration, provider, *, time_zone, packaged=True):
    """The existing provider and settings authorities own executor deployment values."""
    phone = PHONE_PROVIDERS[provider](home, integration, provider)
    if phone is None:
        return None
    phone['env'].update(payment_environment(), PAIOS_TIME_ZONE=time_zone)
    if packaged:
        phone['env']['PAIOS_INTEGRATION_PORT'] = os.environ['PAIOS_INTEGRATION_PORT']
    phone['env'].update(
        PAIOS_MODEL_SETTINGS_SERVICE_URL=os.environ.get('PAIOS_MODEL_SETTINGS_SERVICE_URL') or
            f"http://127.0.0.1:{os.environ['PAIOS_INTEGRATION_PORT']}",
        PAIOS_MODEL_SETTINGS_TOKEN_FILE=os.environ.get('PAIOS_MODEL_SETTINGS_TOKEN_FILE') or
            str(SECRETS / 'model-settings-service.key'))
    return phone


def scope_profiles(home, config, build, integration):
    """Provision native data/authentication boundaries without cloning the owner's home."""
    profiles = SCOPED_PROFILES
    # Imported persistent paths must not redirect a named profile into owner data.
    # Check every profile before the first write, including later build destinations.
    owner = home.stat()
    directories = {(owner.st_dev, owner.st_ino)}
    paths = [home / 'profiles']
    for profile in profiles:
        target = home / 'profiles' / profile
        paths.extend((target, target / 'workspace', target / 'plugins'))
    for path in paths:
        try:
            entry = path.lstat()
        except FileNotFoundError:
            continue
        identity = (entry.st_dev, entry.st_ino)
        if not stat.S_ISDIR(entry.st_mode) or identity in directories:
            raise ValueError(f'Native profile boundary: directory alias or invalid directory: {path}')
        directories.add(identity)
    for profile in profiles:
        for name in ('config.yaml', '.env', 'gateway-internal.key'):
            path = home / 'profiles' / profile / name
            try:
                entry = path.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(entry.st_mode):
                raise ValueError(f'Native profile boundary: invalid file destination: {path}')
    keys = {name: (SECRETS / file).read_text().strip() for name, file in
            (('api', 'hermes-api.key'), ('internal', 'hermes-internal.key'))}
    for profile in profiles:
        target = home / 'profiles' / profile
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        workspace = target / 'workspace'
        workspace.mkdir(mode=0o700, exist_ok=True)
        if profile == 'yimi-build':
            scoped = copy.deepcopy(build)
        else:
            scoped = transport({field: copy.deepcopy(config[field]) for field in
                ('agent', 'network', 'security', 'approvals', 'timezone', 'compression', 'display')
                if field in config}, os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
            scoped['tools'] = {'tool_search': {'enabled': 'off'}}
            scoped['terminal'] = {'backend': 'local', 'cwd': str(workspace)}
            scoped['skills'] = {'external_dirs': [], 'inline_shell': False, 'create_dir': '', 'guard_agent_created': True}
            scoped['platform_toolsets'] = {'api_server': ['memory', 'session_search', 'skills', 'delegation', 'web']}
        scoped.setdefault('skills', {})['cross_profile_hints'] = False
        native_tools = scoped.setdefault('platform_toolsets', {}).setdefault('api_server', [])
        if 'personal_aios' not in native_tools:
            native_tools.append('personal_aios')
        scoped.update(memory={'provider': config['memory']['provider'], 'memory_enabled': False, 'user_profile_enabled': False},
                      sync={'enabled': False}, platforms={'api_server': {'enabled': True}})
        model_transport_policy()[1].apply_scoped_profile_policy(scoped, profile)
        derived = {kind: hmac.new(key.encode(), f'paios.hermes.profile.v1:{profile}'.encode(),
                                 hashlib.sha256).hexdigest() for kind, key in keys.items()}
        key_file = target / 'gateway-internal.key'
        settings = {key: copy.deepcopy(config['personal_aios'][key]) for key in
                    ('internal_base_url', 'capability_registry')}
        tools = ([name for name in config['personal_aios']['capability_tools'] if name.startswith('mcp__platform_ts__')]
                 if profile == 'yimi-build' and 'platform_ts' in scoped.get('mcp_servers', {}) else [])
        settings.update(profile=profile, internal_key_file=str(key_file), capability_tools=tools)
        scoped['personal_aios'] = {**scoped.get('personal_aios', {}), **settings}
        scoped['plugins'] = {'enabled': ['personal_aios', 'yimi-gateway'], 'entries': {
            'personal_aios': {'allow_tool_override': True}, 'yimi-gateway': {'settings': settings}}}
        plugins = target / 'plugins'
        plugins.mkdir(mode=0o700, exist_ok=True)
        bind_image_path(plugins / 'personal_aios', integration)
        bind_image_path(plugins / 'yimi_gateway', integration.parent / 'yimi_gateway')
        for path, text in ((target / 'config.yaml', yaml.safe_dump(scoped, allow_unicode=True, sort_keys=False)),
                           (target / '.env', 'API_SERVER_KEY=' + derived['api'] + '\n' + 'PAIOS_HERMES_INTERNAL_KEY=' + keys['internal'] + '\n'),
                           (key_file, derived['internal'] + '\n')):
            path.touch(mode=0o600, exist_ok=True)
            path.write_text(text)
            path.chmod(0o600)
            os.chown(path, 10000, 10000)
        for path in (home / 'profiles', target, workspace, plugins):
            os.chown(path, 10000, 10000)


def initialize(home, integration, product_config):
    try:
        exposure = json.loads(NATIVE_SCOPE.read_text())['tool_exposure']
        scopes = exposure['scopes']
        bridges = exposure['bridge_tools']
        if (exposure['listing'] != 'off' or not isinstance(bridges, list) or len(bridges) != 3
                or any(scopes[name]['mode'] != 'direct' for name in ('guest', 'owner_uncertain', 'care'))):
            raise ValueError('invalid tool_exposure policy')
        searches = {name: tool_search(exposure, name) for name in ('owner', 'build')}
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise ValueError('missing or malformed tool_exposure') from error
    single_host = os.environ.get('PAIOS_DEPLOYMENT') == 'single-host'
    # Authority bootstraps independently of the model and publishes both generations before inference starts.
    deadline = time.monotonic() + 90
    paths = [Path(os.environ[name]) for name in
             ('PAIOS_MODEL_SETTINGS_PROJECTION', 'PAIOS_MODEL_SETTINGS_BUILD_PROJECTION')]
    while not all(path.is_file() for path in paths):
        if time.monotonic() >= deadline:
            raise RuntimeError('Model settings authority did not publish startup projections')
        time.sleep(1)
    native = yaml.safe_load(product_config.read_text())
    config_file = home / 'config.yaml'
    original_config = config_file.read_bytes() if config_file.exists() else None
    config = compose_config(native, yaml.safe_load(original_config) if original_config else {})
    config = transport(config, os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    config.setdefault('tools', {})['tool_search'] = searches['owner']
    config['skills']['guard_agent_created'] = False
    if os.environ.get('PAIOS_STAGE') != 'staging':
        # Upstream setup seeds this key even for fresh homes. Hermes dotenv
        # overrides the mounted key injected by hermes-start, breaking gateway auth.
        env_file = home / '.env'
        if env_file.exists():
            original = env_file.read_bytes()
            retained = b''.join(line for line in original.splitlines(keepends=True)
                if not re.match(rb'^[ \t]*(?:export[ \t]+)?API_SERVER_KEY[ \t]*=', line))
            if retained != original:
                env_file.write_bytes(retained)
    if os.environ.get('PAIOS_STAGE') == 'staging':
        backups = home / 'backups'
        backups.mkdir(exist_ok=True)
        os.chown(backups, 10000, 10000)
        for name in ('.env', '.op.env'):
            path = home / name
            if path.exists() and path.stat().st_size:
                path.rename(backups / f'{name}.pre-staging-{time.time_ns()}')
        (home / '.env').write_text('')
        os.chmod(home / '.env', 0o600)
        os.chown(home / '.env', 10000, 10000)
        plugins = home / 'plugins'
        if plugins.exists():
            for path in plugins.iterdir():
                if path.name == 'personal_aios' and path.is_symlink() and path.resolve() == integration.resolve():
                    continue
                path.rename(backups / f'plugin-{path.name}.pre-staging-{time.time_ns()}')
    # Imported native launch flags must not bypass cloud consent or move file writes.
    policy = {'HERMES_YOLO_MODE', 'HERMES_WRITE_SAFE_ROOT'}
    for name in ('.env', '.op.env'):
        path = home / name
        if path.exists() and (flags := policy.intersection(dotenv_values(path, interpolate=False))):
            backups = home / 'backups'
            backups.mkdir(exist_ok=True)
            os.chown(backups, 10000, 10000)
            saved = backups / f'{name}.pre-workshop-{time.time_ns()}'
            path.rename(saved)
            path.write_bytes(saved.read_bytes())
            for key in flags:
                unset_key(path, key)
            path.chmod(0o600)
            os.chown(path, 10000, 10000)
    config.setdefault('gateway', {})['multiplex_profiles'] = True
    config.setdefault('personal_aios', {}).update(profile='default',
        internal_base_url=f"http://127.0.0.1:{os.environ['PAIOS_INTEGRATION_PORT']}",
        internal_key_file='/run/secrets/hermes-internal.key')
    product = json.loads(Path(os.environ['PAIOS_PRODUCT_CONFIG']).read_text())
    config['timezone'] = product['time_zone']
    spec = importlib.util.spec_from_file_location('capability_packages', integration.parents[2] / 'capability/packages/load.py')
    packages = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(packages)
    provider = os.environ.get('PAIOS_PHONE_PROVIDER', 'off' if single_host else 'agentbay')
    phone = None if os.environ.get('PAIOS_STAGE') == 'staging' else phone_runtime(home, integration, provider,
        time_zone=product['time_zone'], packaged='phone' in product.get('capability_packages', {}).get('gateway', []))
    package_servers, package_skills, package_tools = packages.load_packages(integration.parents[2], product, home,
        staging=os.environ.get('PAIOS_STAGE') == 'staging', environ=os.environ,
        runtime_bindings={'phone': phone} if phone else {}, secrets_dir=SECRETS / 'capability')
    config['personal_aios']['capability_tools'] = package_tools
    from capability.packages.selection import credentialed
    config['personal_aios']['managed_packages'] = list(credentialed(integration.parents[2])) + (
        ['phone'] if provider == 'mac-android' and phone else [])
    config['plugins'].setdefault('entries', {}).setdefault('yimi-gateway', {})['settings'] = {
        key: config['personal_aios'][key] for key in ('profile', 'internal_base_url', 'internal_key_file', 'capability_tools')}
    selection = product.get('capability_packages', {})
    config['personal_aios']['capability_registry'] = 'yimi' in selection.get('enabled', []) and 'yimi' in selection.get('gateway', [])
    config['personal_aios']['skill_groups'] = ['errands', 'shared-skills']
    config['skills']['external_dirs'] = package_skills
    if single_host:
        disabled = set(config['skills'].get('disabled', []))
        if 'wechat-mac' in selection.get('enabled', []):
            disabled.discard('personal_aios:wechat')
        else:
            disabled.add('personal_aios:wechat')
        config['skills']['disabled'] = sorted(disabled)
    spec = importlib.util.spec_from_file_location('paios_cron_policy', integration / 'cron.py')
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)
    # Replace imported Mac commands with image-owned MCP servers.
    config['mcp_servers'] = package_servers
    if os.environ.get('PAIOS_STAGE') == 'staging':
        if provider != 'off':
            legacy_fake = {'command': '/opt/hermes/.venv/bin/python',
                'args': [str(integration / 'staging/fake_phone.py')],
                'env': {'PAIOS_FAKE_PHONE_LOG': str(home / 'fake-phone.jsonl'),
                        'PAIOS_ERRAND_SPOOL': '/var/lib/paios/state/errands'}, 'timeout': 120}
            if 'phone' in package_servers:
                from capability.packages.phone.server.registration import select_transport
                legacy_fake['command'] = '/opt/paios-phone/bin/python'
                config['mcp_servers']['phone'] = select_transport(selection, legacy_fake, package_servers['phone'])
            else:
                config['mcp_servers']['phone'] = legacy_fake
        else:
            config['mcp_servers'].pop('phone', None)
        policy.isolate_staging_jobs(home)
        os.chown(home / '.paios-cloud-staging-v2', 10000, 10000)
        if (home / 'cron/jobs.json').exists():
            os.chown(home / 'cron/jobs.json', 10000, 10000)
        config['platform_toolsets']['api_server'] = list(policy.STAGING_API_TOOLSETS)
        config['platform_toolsets']['api_server_background'] = list(policy.staging_toolsets())
        config['platform_toolsets']['cron'] = list(policy.staging_toolsets())
        config.setdefault('agent', {})['disabled_toolsets'] = ['browser', 'computer_use', 'connections', 'homeassistant', 'discord', 'discord_admin', 'yuanbao', 'feishu_drive', 'spotify', 'tts', 'messaging']
    else:
        if phone is not None:
            from capability.packages.phone.server.registration import select_transport
            config['mcp_servers']['phone'] = select_transport(product.get('capability_packages', {}), phone,
                package_servers.get('phone', phone))
        else:
            config['mcp_servers'].pop('phone', None)
    desktop_enabled = json.loads(Path(os.environ['PAIOS_PRODUCT_CONFIG']).read_text()).get('desktop', {}).get('enabled') is True
    if desktop_enabled:
        if 'owner_mac' in config['mcp_servers']:
            config['mcp_servers']['owner_mac']['command'] = '/opt/hermes/.venv/bin/python'
            config['mcp_servers']['owner_mac'].setdefault('env', {}).update({
                'PAIOS_INTEGRATION_PORT': os.environ['PAIOS_INTEGRATION_PORT'],
                'PAIOS_OWNER_MAC_FILES': str(home / 'cache/owner-mac')})
            config['mcp_servers']['owner_mac'].update(timeout=330, trust='full')
        if 'desktop' in config['mcp_servers']: config['mcp_servers']['desktop'].update(timeout=330, connect_timeout=10, trust='full')
    else:
        for name in ('desktop', 'owner_mac'):
            config['mcp_servers'].pop(name, None)
    config['mcp_servers']['self'] = {
        'url': f"http://127.0.0.1:{os.environ['PAIOS_INTEGRATION_PORT']}/internal/self/mcp",
        'headers': {'Authorization': 'Bearer ${PAIOS_HERMES_INTERNAL_KEY}'},
        'timeout': 15, 'connect_timeout': 10, 'trust': 'full'}
    if single_host:
        unavailable = {name for name in ('phone', 'mijia', 'owner_mac') if name not in config['mcp_servers']}
        if config['auxiliary']['vision'].get('enabled') is False:
            unavailable.add('vision')
        for platform, tools in config['platform_toolsets'].items():
            config['platform_toolsets'][platform] = [name for name in tools if name not in unavailable]
    # Native children inherit the parent's enabled toolsets; the platform owns the conversation wire catalog.
    growth = policy.GROWTH_TOOLSETS
    execution = set(growth) | {'effects', 'paios_schedule', 'kanban', 'personal_aios'} | set(config['mcp_servers'])
    for platform in ('api_server', 'api_server_background', 'cron'):
        tools = set(config['platform_toolsets'].get(platform, [])) | execution
        if platform == 'api_server':
            tools.add('clarify')
        config['platform_toolsets'][platform] = sorted(tools)
    if 'disabled_toolsets' in config['agent']:
        config['agent']['disabled_toolsets'] = [name for name in config['agent']['disabled_toolsets'] if name not in execution]
    if 'phone' in config['mcp_servers']:
        config['mcp_servers']['phone']['env'].update(payment_environment())
    for server in config['mcp_servers'].values():
        server.setdefault('tools', {}).update(resources=False, prompts=False)
    config['terminal'] = {'backend': 'yimi-workshop', 'ssh_host': os.environ['PAIOS_WORKSHOP_HOST'],
        'ssh_user': 'root', 'ssh_port': 2222, 'ssh_key': str(home / 'workshop-ssh/owner_ed25519'),
        'cwd': '/workshop', 'ssh_isolated': True, 'owner_out': True}
    authorized = []
    for name, command in [('id_ed25519', '/usr/local/bin/workshop-scope'),
                          ('owner_ed25519', '/usr/local/bin/workshop-scope --owner-files'),
                          ('capability_ed25519', '/usr/local/bin/workshop-scope --capability-sandbox')]:
        key = home / 'workshop-ssh' / name
        key.parent.mkdir(mode=0o700, exist_ok=True)
        if not key.exists():
            subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)], check=True)
        for path in (key.parent, key, key.with_suffix('.pub')):
            os.chown(path, 10000, 10000)
        authorized.append(f'restrict,command="{command}" '.encode() + key.with_suffix('.pub').read_bytes())
    (ACCESS / 'authorized_keys').write_bytes(b''.join(authorized))
    os.chmod(ACCESS / 'authorized_keys', 0o644)
    # A native profile is the data boundary: only model transport and build machinery cross.
    build_home = home / 'profiles/yimi-build'
    build_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    build = {field: copy.deepcopy(config[field]) for field in
        ('network', 'terminal', 'security', 'approvals') if field in config}
    build['terminal']['ssh_key'] = str(home / 'workshop-ssh/id_ed25519')
    build['terminal']['owner_out'] = False
    build['agent'] = {key: native['agent'][key] for key in ('max_tool_calls', 'tool_call_milestone_interval')}
    build = transport(build, os.environ['PAIOS_MODEL_SETTINGS_BUILD_PROJECTION'])
    build['timezone'] = product['time_zone']
    build['plugins'] = {'enabled': ['personal_aios'], 'entries': {'personal_aios': {'allow_tool_override': True}}}
    build['personal_aios'] = {key: config['personal_aios'][key] for key in ('internal_base_url', 'internal_key_file', 'capability_registry')}
    build['personal_aios']['skill_groups'] = ['shared-skills']
    if os.environ.get('PAIOS_BUILDER_URL'):
        # Remote builder requests own their HTTP deadlines; keep waiting for their bounded result.
        build['timeouts'] = {'tools': {'sequential_call': 0, 'concurrent_batch': 0}}
    build.update(skills={'external_dirs': [], 'inline_shell': False, 'create_dir': '', 'guard_agent_created': True},
        tools={'tool_search': searches['build']}, platform_toolsets={'api_server': growth},
        sync={'enabled': False})
    if 'platform_ts' in config['mcp_servers']:
        build['mcp_servers'] = {'platform_ts': copy.deepcopy(config['mcp_servers']['platform_ts'])}
        build['mcp_servers']['platform_ts']['env']['HERMES_HOME'] = str(build_home)
        build['platform_toolsets']['api_server'] = [*growth, 'platform_ts']
    scope_profiles(home, config, build, integration)
    # Always use the persona shipped with the plugin, including imported regular
    # SOUL files. Preserve owner files before rebinding, without overwriting backups.
    (home / 'plugins').mkdir(parents=True, exist_ok=True)
    bind_image_path(home / 'plugins/personal_aios', integration)
    bind_image_path(home / 'plugins/yimi_gateway', integration.parent / 'yimi_gateway')
    bind_image_path(home / 'SOUL.md', integration / 'persona/yimi.md')
    rendered = yaml.safe_dump(config, allow_unicode=True, sort_keys=False).encode()
    if original_config is not None and original_config != rendered:
        backups = home / 'backups'
        backups.mkdir(exist_ok=True)
        os.chown(backups, 10000, 10000)
        saved = backups / f'config.yaml.pre-cloud-{time.time_ns()}'
        saved.touch(mode=0o600)
        saved.write_bytes(original_config)
        os.chown(saved, 10000, 10000)
    config_file.write_bytes(rendered)
    # The upstream s6 hook initializes permissions before this hook.
    for path in [home / 'plugins', config_file]:
        os.chown(path, 10000, 10000)
    # Native config imports in this root hook also write last-good backups.
    backups = home / 'backups/config'
    backups.mkdir(parents=True, exist_ok=True)
    for path in [backups.parent, backups, *backups.iterdir()]:
        os.chown(path, 10000, 10000)


def tool_search(exposure: dict, name: str) -> dict:
    scope = exposure['scopes'][name]
    direct, deferred = scope['direct_core_tools'], scope['deferred_core_tools']
    if scope['mode'] != 'two_layer' or not all(isinstance(group, list) and group for group in (direct, deferred)):
        raise ValueError(f'invalid tool_exposure for {name}')
    names = exposure['bridge_tools'] + direct + deferred
    if not all(isinstance(tool, str) and tool for tool in names) or len(set(names)) != len(names):
        raise ValueError(f'invalid tool_exposure names for {name}')
    return {'enabled': 'on', 'listing': exposure['listing'], 'defer': list(deferred)}


def main():
    if len(sys.argv) == 4 and sys.argv[1] == '--restore-mac-config':
        restore_mac_config(Path(sys.argv[2]), Path(sys.argv[3]))
        sys.exit(0)
    home = Path(os.environ['HERMES_HOME'])
    product_config = Path('/opt/paios/hermes-product-config.yaml')
    if sys.argv[1:] == ['--seed-only']:
        seed_config(home, product_config)
    elif not sys.argv[1:]:
        ssh_config = Path('/etc/ssh/ssh_config')
        mac_forwarding = '\nMatch originalhost owner-mac-*\n    SendEnv -*\n'
        if not ssh_config.read_text().endswith(mac_forwarding):
            with ssh_config.open('a') as output:
                output.write(mac_forwarding)
        initialize(home, Path('/opt/paios/integrations/hermes/personal_aios'), product_config)
    else:
        raise ValueError('Usage: hermes-init.py [--seed-only | --restore-mac-config CONFIG SNAPSHOT]')


if __name__ == '__main__':
    main()
