"""Live package projection into the existing shared MCP host; no package code runs here."""
import hashlib
import json
from pathlib import Path
import threading
import time
from typing import Literal

_LOCK = threading.RLock()


def request(path: Literal['/capability-check', '/capability-invoke'], body: dict) -> dict:
    from .workshop import builder_config, builder_request
    if builder_config()['builder_url']:
        return builder_request(path, body)

    from hermes_cli.config import load_config
    from .workshop_sandbox import check_capability, invoke_capability
    # The shared MCP host must never use the owner's file-bearing terminal identity.
    terminal = load_config()['terminal'].copy()
    terminal['ssh_key'] = str(Path(terminal['ssh_key']).with_name('capability_ed25519'))
    handlers = {'/capability-check': check_capability,
                '/capability-invoke': invoke_capability}
    return handlers[path](body, terminal=terminal)


def paths():
    from hermes_constants import get_hermes_home
    root = get_hermes_home() / 'capability'
    root.mkdir(parents=True, exist_ok=True)
    return root, root / 'installed.json'


def read_installed():
    _, path = paths()
    return json.loads(path.read_text()) if path.is_file() else {}


def namespace(principal, name):
    return hashlib.sha256(json.dumps(principal, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:8] + '_' + name


def identity(version, name):
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    return mcp_prefixed_tool_name('yimi_shared', version['namespace'] + '__' + name)


def prepare(body):
    version, files = body['version'], body['files']
    result = request('/capability-invoke', {'files': files, 'call': {'method': 'tools/list'}})
    tools = result['result']['tools']
    cap = version['manifest']['extensions']['ai.yimi.capability']
    if set(tool['name'] for tool in tools) != set(cap['tools']):
        raise ValueError('CAPABILITY_PRELOAD_TOOL_MISMATCH')
    root, _ = paths()
    directory = root / 'versions' / namespace(body['principal_id'], version['name']) / version['digest']
    directory.mkdir(parents=True, exist_ok=True)
    for name, content in files.items():
        path = directory / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    prepared = {**version, 'root': str(directory), 'files': list(files), 'tools': tools,
                'namespace': namespace(body['principal_id'], version['digest'] + '_' + version['name']), 'principal_id': body['principal_id']}
    (directory / 'host.json').write_text(json.dumps(prepared))
    return {'tools': [{'identity': identity(prepared, tool['name']), 'name': tool['name']} for tool in tools]}


def staged(principal, version):
    root, _ = paths()
    return json.loads((root / 'versions' / namespace(principal, version['name']) / version['digest'] / 'host.json').read_text())


def activate(body):
    import yaml
    from hermes_constants import get_hermes_home
    from hermes_cli.skills_hub import _clear_skills_cache
    from tools.mcp_tool_discovery import _get_connected_server_for_call
    from tools.registry import registry
    from tools.skills_tool import clear_skills_cache
    from utils import atomic_json_write
    from .model_transport import config_lock, write_yaml_config
    principal = body['principal_id']
    with _LOCK:
        root, path = paths()
        installed = read_installed()
        previous_installed = dict(installed)
        prior = {key: row for key, row in installed.items() if row['principal_id'] == principal}
        if body.get('sync'):
            for key in prior:
                del installed[key]
            for version in body['versions']:
                installed[namespace(principal, version['name'])] = staged(principal, version)
        else:
            key = namespace(principal, body['name'])
            if (installed.get(key) or {}).get('digest') != body['expected']:
                raise ValueError('CAPABILITY_HOST_CAS_CONFLICT')
            if body['next'] is None:
                installed.pop(key, None)
            else:
                installed[key] = staged(principal, body['next'])
        home = get_hermes_home()
        config_path, dynamic_root = home / 'config.yaml', str(root / 'versions') + '/'
        def sync_external_dirs(rows):
            with config_lock(home):
                config = yaml.safe_load(config_path.read_text()) or {}
                dirs = config.setdefault('skills', {}).setdefault('external_dirs', [])
                config['skills']['external_dirs'] = [p for p in dirs if not p.startswith(dynamic_root)] + [
                    str(Path(row['root']) / 'skills') for row in rows.values()]
                write_yaml_config(config_path, config)
            clear_skills_cache()
            _clear_skills_cache()
        atomic_json_write(path, installed)
        sync_external_dirs(installed)
        host = _get_connected_server_for_call('yimi_shared')
        wanted = {identity(row, tool['name']) for row in installed.values() if row['principal_id'] == principal for tool in row['tools']}
        removed = {identity(row, tool['name']) for row in prior.values() for tool in row['tools']} - wanted
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            versions = {row['namespace'] + '__' + tool['name']: row['digest']
                        for row in installed.values() if row['principal_id'] == principal for tool in row['tools']}
            loaded = {tool.name: (tool.meta or {}).get('yimi.version') for tool in host._tools} if host else {}
            if (all(registry.get_entry(name) for name in wanted) and not any(registry.get_entry(name) for name in removed)
                    and all(loaded.get(name) == version for name, version in versions.items())):
                import shutil
                for row in installed.values():
                    keep = {row['digest'], (prior.get(namespace(row['principal_id'], row['name'])) or {}).get('digest')}
                    for old in Path(row['root']).parent.iterdir():
                        if old.name not in keep:
                            shutil.rmtree(old)
                return {'active': True}
            time.sleep(0.05)
        atomic_json_write(path, previous_installed)
        sync_external_dirs(previous_installed)
        raise ValueError('CAPABILITY_HOST_REFRESH_PENDING')


def lookup(tool):
    for row in read_installed().values():
        for name in row['manifest']['extensions']['ai.yimi.capability']['tools']:
            if identity(row, name) == tool:
                cap = row['manifest']['extensions']['ai.yimi.capability']
                return cap, name, {}, tool, row['digest']
    return None


def healthy(body):
    from .workshop_sandbox import BuilderRefusal
    version = staged(body['principal_id'], body['version'])
    files = {name: (Path(version['root']) / name).read_text() for name in version['files']}
    try:
        result = request('/capability-invoke', {'files': files, 'call': {'method': 'tools/list'}})
        return {'healthy': set(row['name'] for row in result['result']['tools']) == set(version['manifest']['extensions']['ai.yimi.capability']['tools'])}
    except (RuntimeError, BuilderRefusal) as error:
        if str(error).removeprefix('The builder failed: ') != 'Capability execution sandbox failed':
            raise
        return {'healthy': False}
