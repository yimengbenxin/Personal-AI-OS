# AI_NATIVE_SPEC
# role: infra
# responsibility: Project selected capability package manifests into native stdio/streamable-http transports, runtime bindings, skills, and tool identities.
# invariants: Resolves deployment paths and secret files explicitly, substitutes integration port and internal key placeholders, and validates manifests against schema.
# forbidden: Do not hardcode host secrets into manifests, silently ignore missing runtime bindings, or leak conflicting shared-host settings.
# entry_usage: load_packages() for Hermes or python3 -I capability/packages/load.py --staging-fakes --root <base> --json
"""Project the single package selection into native transports, skills and tool identities."""
import argparse
import copy
import json
import sys
from collections.abc import Mapping
from pathlib import Path
from string import Template

STAGING_SCHEMA = 'paios.capability-staging-fakes.v1'


class StagingFakeOverlap(ValueError):
    """The staging entry is part of the production adapter."""


def resolve_package_entry(directory: Path, definition: Mapping[str, object]) -> Path | None:
    """Return the package-local script for stdio, or None for a remote transport."""
    if not isinstance(definition, Mapping):
        raise TypeError('Expected an MCP server definition')
    url = definition.get('url')
    if 'command' not in definition and isinstance(url, str) and url.strip():
        return None
    command, args = definition.get('command'), definition.get('args')
    if not isinstance(command, str) or not command.strip() or not isinstance(args, list) or not args:
        raise ValueError('Expected a command and script arguments')
    if not all(isinstance(arg, str) and arg.strip() for arg in args):
        raise ValueError('Invalid script arguments')
    if args[0] == '-m':
        prefix = f'capability.packages.{directory.name}.'
        if len(args) != 3 or args[1] != 'capability.hosts.python' or not args[2].startswith(prefix):
            raise ValueError('Expected a package module for the shared Python host')
        script = args[2].removeprefix(prefix).replace('.', '/') + '.py'
    else:
        script = args[0].removeprefix('${PLUGIN_ROOT}/')
    path = (directory / script).resolve()
    if not path.is_relative_to(directory.resolve()) or not path.is_file():
        raise ValueError('Expected an existing script inside the package')
    return path


def package_server(directory: Path, extension: dict) -> dict:
    servers = json.loads((directory / 'mcp.json').read_text())['mcpServers']
    return servers[extension['runtime']['server']]


def staging_fake_entry(directory: Path, extension: dict, production: Mapping[str, object]) -> Path:
    fake = resolve_package_entry(directory, extension['staging']['fake'])
    modules = extension['provenance']['adapter_modules']
    if fake is None or not isinstance(modules, list) or not all(isinstance(m, str) and m.strip() for m in modules):
        raise ValueError('Expected a local fake and a list of adapter modules')
    if fake == resolve_package_entry(directory, production) or any(fake == (directory / m).resolve() for m in modules):
        raise StagingFakeOverlap('Staging fake matches a production entry or adapter module')
    return fake


def staging_fake_entries(root: Path) -> dict[str, object]:
    root = root.resolve()
    packages = root / 'capability/packages'
    fakes = []
    field = 'capability/packages'
    try:
        for directory in sorted(packages.iterdir()):
            manifest = directory / 'plugin.json'
            if not manifest.is_file():
                continue
            field = manifest.relative_to(root).as_posix()
            extension = json.loads(manifest.read_text())['extensions']['ai.yimi.capability']
            field = (directory / 'mcp.json').relative_to(root).as_posix()
            production = package_server(directory, extension)
            field = manifest.relative_to(root).as_posix() + ':staging.fake'
            fake = staging_fake_entry(directory, extension, production)
            fakes.append(fake.relative_to(root).as_posix())
    except (KeyError, TypeError, ValueError, OSError) as exc:
        code = ('STAGING_FAKE_OVERLAPS_PRODUCTION' if isinstance(exc, StagingFakeOverlap)
                else 'STAGING_FAKE_MANIFEST_INVALID')
        return {'schema_version': STAGING_SCHEMA, 'ok': False, 'error': {
            'code': code, 'field': field, 'cause': str(exc),
            'next_action': 'Check mcp.json, staging.fake and provenance.adapter_modules for this package.',
        }}
    return {'schema_version': STAGING_SCHEMA, 'ok': True, 'fakes': sorted(fakes)}


def transport(directory, definition, home, environ):
    from hermes_cli.agent_plugins import _translate_remote, _translate_stdio
    value = copy.deepcopy(definition)
    extra = {key: value.pop(key) for key in ('timeout', 'connect_timeout', 'trust') if key in value}
    value.setdefault('type', 'stdio' if 'command' in value else 'streamable-http')
    command = value.get('command', '')
    if value['type'] == 'stdio':
        value['command'] = Path(command).name
        result = _translate_stdio(value, directory, home / 'capability/data' / directory.name, False)
        if result['args'] and result['args'][0].endswith('.py') and not Path(result['args'][0]).is_absolute():
            result['args'][0] = str(directory / result['args'][0])
        if command == 'python3':
            result['command'] = sys.executable
        elif command.startswith('/'):
            result['command'] = command
    else:
        result = _translate_remote(value)
        result['url'] = Template(result['url']).safe_substitute(environ)
        if 'PAIOS_INTEGRATION_PORT' in environ:
            from urllib.parse import urlsplit, urlunsplit
            url = urlsplit(result['url'])
            result['url'] = urlunsplit(url._replace(netloc='127.0.0.1:' + environ['PAIOS_INTEGRATION_PORT']))
        result['headers'] = {key: Template(val).safe_substitute({
                                 'HERMES_INTERNAL_KEY': '${PAIOS_HERMES_INTERNAL_KEY}',
                                 'PAIOS_HERMES_INTERNAL_KEY': '${PAIOS_HERMES_INTERNAL_KEY}'})
                             for key, val in result.get('headers', {}).items()}
    result.update(extra)
    result.setdefault('env', {}).update(HERMES_HOME=str(home), PYTHONPATH=str(directory.parents[2]) + ':/opt/hermes')
    return result


def bind_runtime(definition, binding, secret_names=(), environ=None):
    """The host supplies deployment paths; packages name the secret files they consume."""
    result = copy.deepcopy(definition)
    values = {**(environ or {}), **binding.get('env', {})}
    result.update({key: binding[key] for key in ('command', 'cwd', 'timeout', 'connect_timeout') if key in binding})
    result['env'] = {key: (Template(value).substitute(values) if binding else Template(value).safe_substitute(values))
                     for key, value in {**binding.get('env', {}), **result.get('env', {})}.items()}
    for name in secret_names:
        if name in values:
            result['env'][name] = str(Path(values[name]).expanduser())
    return result


def load_packages(root, product, home, *, staging=False, environ=None, runtime_bindings=None,
                  secrets_dir=Path('/run/secrets/capability')):
    import jsonschema
    from tools.mcp_tool_schema import mcp_prefixed_tool_name

    from capability.packages.secrets import resolve
    from capability.packages.selection import selected

    environ = dict(environ or {})
    servers, skills, tools, shared, shared_env = {}, [], [], [], {}
    selection = product.get('capability_packages', {})
    for name in selected(root, selection, secrets_dir):
        if name == 'yimi':
            if name in selection.get('gateway', []):
                shared.append('registry=integrations.hermes.personal_aios.package_host_registry')
                for key in ('PAIOS_BUILDER_URL', 'PAIOS_BUILDER_TOKEN_FILE'):
                    if environ.get(key):
                        shared_env[key] = environ[key]
            continue
        directory = root / 'capability/packages' / name
        if directory.resolve().parent != (root / 'capability/packages').resolve():
            raise ValueError('capability_package_path_invalid')
        manifest = json.loads((directory / 'plugin.json').read_text())
        extension = manifest['extensions']['ai.yimi.capability']
        jsonschema.validate(manifest, json.loads((root / 'capability/contracts/upstream/plugin-1.0.0.schema.json').read_text()))
        jsonschema.validate(extension, json.loads((root / 'capability/contracts/manifest.v1.schema.json').read_text()))
        gateway = name in selection.get('gateway', []) or name not in selection.get('enabled', [])
        if not gateway:
            continue
        server = extension['runtime']['server']
        definition = package_server(directory, extension)
        if staging and server != 'platform_ts':
            staging_fake_entry(directory, extension, definition)
            definition = {**{key: definition[key] for key in ('timeout',) if key in definition},
                          **extension['staging']['fake'], 'type': 'stdio'}
            if Path(definition['command']).name.startswith('python'):
                definition['command'] = '/opt/hermes/.venv/bin/python'
        declared = set(definition.get('env', {}))
        definition = transport(directory, definition, home, environ)
        if not staging:
            definition = bind_runtime(definition, (runtime_bindings or {}).get(server, {}),
                                      [secret['name'] for secret in extension['secrets']], environ)
            secrets = {secret['name'] for secret in extension['secrets']}
            if extension['runtime']['host'] == 'dedicated' and secrets and (
                    secrets <= declared or extension['maintainer'] == 'yimi'):
                paths = resolve(secrets, secrets_dir)
                if paths is None:
                    continue
                definition['env'].update(paths)
        definition.update({key: extension['runtime'][key] for key in ('lazy', 'idle_timeout_seconds')})
        if staging:
            definition['env']['PAIOS_FAKE_' + server.upper() + '_LOG'] = str(home / ('fake-' + server + '.jsonl'))
        if definition.get('args', [])[:2] == ['-m', 'capability.hosts.python']:
            shared.extend(server + '=' + module for module in definition['args'][2:])
            # Hermes starts stdio servers with only their configured env: the one shared process carries every
            # member's declared, already-bound runtime values (never its per-package PLUGIN_* paths).
            for key in declared:
                if shared_env.setdefault(key, definition['env'][key]) != definition['env'][key]:
                    raise ValueError('capability_server_conflict')
        elif server in servers:
            if servers[server] != definition:
                raise ValueError('capability_server_conflict')
        else:
            servers[server] = definition
        skills.append(str(directory / 'skills'))
        if gateway:
            tools.extend('mcp__' + server + '__' + tool for tool in extension['tools'])
            if definition.get('args', [])[:2] == ['-m', 'capability.hosts.python']:
                tools.extend(mcp_prefixed_tool_name('yimi_shared', server + '__' + tool) for tool in extension['tools'])
            else:
                tools.extend(mcp_prefixed_tool_name(server, tool) for tool in extension['tools']
                             if mcp_prefixed_tool_name(server, tool) != 'mcp__' + server + '__' + tool)
            if server in ('messaging', 'platform_ts'):
                tools.extend(extension['tools'])
    if shared:
        servers['yimi_shared'] = {'command': '/opt/hermes/.venv/bin/python',
            'args': ['-m', 'capability.hosts.python', *shared], 'cwd': str(root),
            'env': {**shared_env, 'HERMES_HOME': str(home), 'PYTHONPATH': str(root) + ':/opt/hermes'},
            'timeout': 60, 'lazy': True, 'idle_timeout_seconds': 900}
    return servers, skills, tools


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--staging-fakes', action='store_true', required=True)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--json', action='store_true', required=True)
    result = staging_fake_entries(parser.parse_args().root)
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if result['ok'] else 1)
