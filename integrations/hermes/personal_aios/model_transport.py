"""Read authority transport projections and register a private native secret source."""
import asyncio
from contextlib import ExitStack, contextmanager
import copy
import fcntl
import json
import os
from pathlib import Path
from urllib.request import Request, urlopen

TRANSPORT_FIELDS = frozenset({
    'model', 'providers', 'custom_providers', 'fallback_providers', 'fallback_model', 'fallback',
    'credential_pool_strategies', 'model_catalog', 'model_overrides', 'models_dev', 'openrouter',
    'bedrock', 'vertex', 'nous', 'local_runtime', 'smart_model_routing', 'delegation', 'auxiliary', 'cron', 'workshop',
})
SCOPED_BRAIN_PROFILES = ('yimi-guest', 'yimi-uncertain', 'yimi-care')

def apply_scoped_profile_policy(config, profile):
    if profile in (*SCOPED_BRAIN_PROFILES, 'yimi-build'):
        config.setdefault('auxiliary', {}).setdefault('background_review', {})['enabled'] = False
    return config

def _validate_projection(projection):
    if not projection['configured'] and projection['config']['model'].get('enabled') is not False:
        raise ValueError('Model credentials must be configured in 模型与密钥')
    if (not isinstance(projection['revision'], int) or projection['revision'] < (1 if projection['configured'] else 0)
            or projection['group'] not in {'brain', 'build'} or not isinstance(projection['config'], dict)
            or not isinstance(projection['credentials'], list)
            or not {'model', 'fallback_providers'} <= projection['config'].keys()
            or set(projection['config']) - TRANSPORT_FIELDS):
        raise ValueError('Invalid model settings projection')
    return projection

def read_projection(path):
    return _validate_projection(json.loads(Path(path).read_text()))

def _validate_routes(projection):
    from hermes_cli.runtime_provider import validate_agent_route_contexts
    validate_agent_route_contexts(projection['config'])
    repair = projection['config'].get('workshop', {}).get('repair', {})
    if repair and repair.get('enabled') is not False:
        validate_agent_route_contexts({'model': repair, 'fallback_providers': repair.get('fallback_providers', [])})

def service_post(path, body, *, url_env='PAIOS_MODEL_SETTINGS_SERVICE_URL', timeout=15.0, opener=None):
    token = Path(os.environ['PAIOS_MODEL_SETTINGS_TOKEN_FILE']).read_text().strip()
    request = Request(os.environ[url_env].rstrip('/') + path, data=json.dumps(body).encode(),
        headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
    with (opener or urlopen)(request, timeout=timeout) as response:
        return response.read(65536)

@contextmanager
def config_lock(home):
    lock = Path(home) / '.config.yaml.lock'
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open('a') as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

def _write_private_bytes(path, raw):
    path = Path(path)
    pending = path.with_suffix(f'.{os.getpid()}.config-tmp')
    pending.write_bytes(raw)
    pending.chmod(0o600)
    pending.replace(path)

def write_yaml_config(path, data):
    import yaml
    _write_private_bytes(path, yaml.safe_dump(data, allow_unicode=True, sort_keys=False).encode('utf-8'))

def retire_generation(path):
    """Remove an authority generation so a build from before the settings authority composes its own
    product transport, whose keys its own start loads from the legacy key files."""
    import yaml
    path = Path(path)
    if not path.exists():
        return False
    config = yaml.safe_load(path.read_text()) or {}
    if 'model_settings' not in config:
        return False
    config = {key: value for key, value in config.items() if key not in TRANSPORT_FIELDS | {'model_settings', 'secrets'}}
    path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True))
    return True

def projected_config(config, path):
    """Install the complete managed namespaces; retain policy outside those namespaces."""
    projection = read_projection(path)
    _validate_routes(projection)
    result = copy.deepcopy({key: value for key, value in config.items() if key not in TRANSPORT_FIELDS})
    result.update(copy.deepcopy(projection['config']))
    if 'request_overrides' in result['model']:
        for provider in result.get('providers', {}).values():
            provider.pop('extra_body', None)
        fallbacks = [*result['fallback_providers'],
                     *(item for role in ('delegation', 'cron') for item in result.get(role, {}).get('fallback_providers', [])),
                     *result.get('workshop', {}).get('repair', {}).get('fallback_providers', [])]
        for fallback in fallbacks:
            fallback.setdefault('request_overrides', {})
    if 'agent' in result:
        result['agent'].pop('reasoning_effort', None)
        result['agent'].pop('reasoning_overrides', None)
    if result.get('delegation', {}).get('backend'):
        result['delegation']['backend'] = 'default'
    result['model_settings'] = {key: projection[key] for key in ('environment_id', 'profile', 'revision', 'group')}
    result['secrets'] = {'environment': 'profile', 'personal_aios': {
        'enabled': projection['configured'], 'projection': str(Path(path).resolve())}}
    return result

def credential(projection, handle):
    """The service credential and provider value remain in the inference process."""
    payload = service_post('/internal/model-settings/credential',
        {**{key: projection[key] for key in ('environment_id', 'profile', 'revision')}, 'handle': handle}, opener=urlopen)
    return json.loads(payload)['key']

def register_source():
    from agent.secret_sources.base import SecretSource, FetchResult, ErrorKind
    from agent.secret_sources.registry import register_source as native_register

    class AuthoritySource(SecretSource):
        name, label, shape = 'personal_aios', 'Model Settings', 'bulk'
        override_existing_default = True

        def fetch(self, cfg, home_path):
            result = FetchResult()
            try:
                projection = read_projection(cfg['projection'])
                result.secrets = {binding['name']: credential(projection, binding['handle']) for binding in projection['credentials']}
                return result if result.secrets else result.fail('Model credentials are not configured', ErrorKind.NOT_CONFIGURED)
            except (OSError, ValueError, KeyError):
                return result.fail('Model credential authority unavailable', ErrorKind.NOT_CONFIGURED)

    native_register(AuthoritySource(), replace=True)

def initialize_credentials(home):
    """Fail before startup if this generation cannot hydrate its own credentials."""
    from hermes_cli.env_loader import hydrate_profile_secret_sources, install_profile_secret_source_values
    from hermes_cli.auth import PROVIDER_REGISTRY
    from dotenv import dotenv_values, unset_key
    register_source()
    projection = read_projection(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    names = {name for provider in PROVIDER_REGISTRY.values() for name in provider.api_key_env_vars} | {
        'PAIOS_DEEPSEEK_API_KEY', 'PAIOS_SILICONFLOW_API_KEY', 'PAIOS_BUILDER_API_KEY',
        *(binding['name'] for binding in projection['credentials']),
        *(name for name in os.environ if name.startswith('PAIOS_MODEL_KEY_'))}
    for name in names:
        os.environ.pop(name, None)
    for file in (Path(home) / '.env', Path(home) / '.op.env'):
        if file.exists():
            stored = dotenv_values(file, interpolate=False)
            for name in (names & stored.keys()) | {key for key in stored if key.startswith('PAIOS_MODEL_KEY_')}:
                unset_key(file, name)
    if projection['configured']:
        values = hydrate_profile_secret_sources(Path(home))
    else:
        install_profile_secret_source_values(Path(home), {})
        values = {}
    if any(not values.get(binding['name']) for binding in projection['credentials']):
        raise ValueError('Model credentials must be configured in 模型与密钥')
    from importlib import import_module
    for module in ('model_usage', 'model_task_admission'):
        import_module(f'{__package__}.{module}' if __package__ else module).install()

def _targets_for(home, group, build_targets=None):
    home = Path(home)
    if group == 'brain':
        return [home, *(home / 'profiles' / p for p in SCOPED_BRAIN_PROFILES
                        if (home / 'profiles' / p / 'config.yaml').is_file())]
    if build_targets is not None:
        return [Path(p) for p in build_targets]
    return [p for p in (home / 'profiles/yimi-build', home / 'workshop') if (p / 'config.yaml').is_file()] or [home / 'workshop']

def activate(home, projections, build_targets=None, *, prefetched_credentials=None):
    """Install a prepared generation while the caller holds the native idle gates."""
    if not isinstance(projections, list) or not projections:
        raise ValueError('Invalid model generation')
    import yaml
    from hermes_cli.env_loader import get_secret_source_values, install_profile_secret_source_values
    from agent.auxiliary_client import shutdown_cached_clients
    layout = json.loads(Path(__file__).with_name('model-settings-projection-layout.json').read_text())
    target_groups = [(projection, _targets_for(home, projection['group'], build_targets)) for projection in projections]
    with ExitStack() as stack:
        for locked_dir in sorted({t.resolve() for _, targets in target_groups for t in targets}):
            stack.enter_context(config_lock(locked_dir))
        prepared = []
        for projection, targets in target_groups:
            serialized = json.dumps(projection, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\n'
            immutable = layout['immutable_directories'][str(projection.get('projection_version', 1))]
            staged = []
            for target in targets:
                current = target / 'config.yaml'
                old = current.read_bytes()
                revision = target / 'model-settings' / immutable / str(projection['revision']) / (projection['profile'] + '.json')
                revision.parent.mkdir(parents=True, exist_ok=True)
                if revision.exists():
                    if revision.read_text() != serialized:
                        raise ValueError('Model revision is immutable')
                else:
                    revision.write_text(serialized)
                    revision.chmod(0o400)
                staged.append((target, current, old, apply_scoped_profile_policy(
                    projected_config(yaml.safe_load(old) or {}, revision),
                    target.name if target.parent.name == 'profiles' else None)))
            values = (prefetched_credentials[projection['group']]
                      if prefetched_credentials is not None and projection['group'] in prefetched_credentials
                      else {binding['name']: credential(projection, binding['handle']) for binding in projection['credentials']})
            prepared.extend((target, current, old, config, values, get_secret_source_values(target)) for target, current, old, config in staged)
        try:
            for target, current, _, config, values, _ in prepared:
                write_yaml_config(current, config)
                install_profile_secret_source_values(target, values)
            shutdown_cached_clients()
        except Exception:
            for target, current, old, _, _, values in prepared:
                _write_private_bytes(current, old)
                install_profile_secret_source_values(target, values)
            raise
    return {'status': 'effective', 'revision': projections[0]['revision']}

def _adapters_for(adapter):
    runner, found = getattr(adapter, 'gateway_runner', None), {}
    stack = [adapter, getattr(runner, 'adapters', None), getattr(runner, '_profile_adapters', None)]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            stack.extend(item.values())
        elif item is not None:
            found[id(item)] = item
    return tuple(found.values())

def _is_busy(adapters, scheduler, async_delegation):
    return (any(getattr(item, '_model_settings_aux', 0)
                or (callable(work := getattr(item, 'active_agent_work_count', None)) and work()) for item in adapters)
            or bool(scheduler._running_job_ids or scheduler._running_fire_owners)
            or any(record.get('status') in async_delegation._LIVE_STATES for record in async_delegation._records.values()))

def _fetch_credentials(projections):
    prefetched = {}
    for projection in projections:
        _validate_routes(_validate_projection(projection))
        prefetched[projection['group']] = {binding['name']: credential(projection, binding['handle'])
                                           for binding in projection['credentials']}
    return prefetched

async def activation_request(adapter, request):
    """Service-only IPC; agents have neither this token nor this endpoint schema."""
    import hmac
    from aiohttp import web
    from cron import scheduler
    from tools import async_delegation
    token = Path(os.environ['PAIOS_MODEL_SETTINGS_TOKEN_FILE']).read_text().strip()
    if not hmac.compare_digest(request.headers.get('Authorization', ''), 'Bearer ' + token):
        raise web.HTTPUnauthorized()
    body = await request.json()
    projections, rev = body['projections'], body['revision']
    if (not isinstance(projections, list) or not 1 <= len(projections) <= 2
            or any(item['revision'] != rev for item in projections)
            or len({item['group'] for item in projections}) != len(projections)):
        raise web.HTTPBadRequest(text='Invalid model generation')
    reply = lambda status, code: web.json_response({'status': status, 'revision': rev}, status=code)
    busy = lambda items: any(getattr(item, '_model_settings_activating', False) for item in items) or _is_busy(items, scheduler, async_delegation)
    if busy(_adapters_for(adapter)):
        return reply('pending', 409)
    try:
        prefetched = await asyncio.to_thread(_fetch_credentials, projections)
    except (ValueError, OSError, KeyError):
        return reply('failed', 422)
    adapters = _adapters_for(adapter)
    if busy(adapters):
        return reply('pending', 409)
    for item in adapters:
        item._model_settings_activating = True
    def commit():
        with scheduler._running_lock, async_delegation._records_lock:
            return None if _is_busy(adapters, scheduler, async_delegation) else activate(
                Path(os.environ['HERMES_HOME']), projections, prefetched_credentials=prefetched)
    try:
        result = await asyncio.to_thread(commit)
    except (ValueError, OSError, KeyError):
        return reply('failed', 422)
    finally:
        for item in adapters:
            item._model_settings_activating = False
    return reply('pending', 409) if result is None else web.json_response(result)

if __name__ == '__main__':
    import sys
    if sys.argv[1] != 'retire':
        raise SystemExit('usage: model_transport.py retire <config.yaml>...')
    for name in sys.argv[2:]:
        retire_generation(name)
