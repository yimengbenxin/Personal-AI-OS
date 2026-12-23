# AI_NATIVE_SPEC
# role: core
# responsibility: Run selected release forward migrations and declared rollback projections while keeping Compose as the sole container authority.
# invariants: Records structured migration receipts from container stdout, validates release-contract.json service roles, and grants RW legacy mount only to declared rollback projections.
# forbidden: Do not mount legacy home writable during forward migrations or invent undeclared service roles.
# entry_usage: Imported by release.py, release_build.py, release_checks.py, release_compose.py, release_watchdog.py, and staging_snapshot_restore.py.
"""Run the selected release's migrations; Compose remains the only container authority."""
import json
from pathlib import Path
import re
import subprocess
import uuid

SERVICE_ROLE_RE = re.compile(r'^(?:unit:[a-z][a-z-]*|steady|job)$')


def recorded(run, args, receipt, field):
    try:
        result = run(args, capture_output=True)
    except subprocess.CalledProcessError as error:
        if error.stdout:
            try:
                receipt[field] = json.loads(error.stdout)
            except json.JSONDecodeError:
                pass
        raise
    if result.stdout:
        receipt[field] = json.loads(result.stdout)


def projection(source):
    declaration = Path(source) / 'deploy/cloud/release-hooks.json'
    if not declaration.exists():
        return None
    return json.loads(declaration.read_text()).get('rollback_projection')


def project_rollback(host, source, target, receipt):
    hook = projection(source)
    if not hook:
        return
    definition = host.definition(target)
    mount = next(mount for mount in definition['services'][hook['source_service'] + host.suffix]['volumes']
                 if mount['target'] == hook['source_target'])
    volume = definition['volumes'][mount['source']]['name'] if mount['type'] == 'volume' else mount['source']
    # Only this declared projection receives a writable legacy home; forward migration retains its RO mount.
    recorded(host.runner(source), ['run', '--rm', '--no-deps', '--pull', 'never', '--user', '0:0',
             '-v', f"{volume}:{hook['writable_target']}:rw", hook['service'] + host.suffix, *hook['command']],
             receipt, 'memory_projection')


def release_contract(release):
    path = Path(release) / 'deploy/cloud/release-contract.json'
    return json.loads(path.read_text()) if path.is_file() else {}


def conditional_off(contract, env):
    """Packages disabled by single-host switches; empty outside single-host or when unmapped."""
    if env.get('PAIOS_DEPLOYMENT') != 'single-host':
        return set()
    return {name for name, flag in contract.get('conditional_capability_packages', {}).items()
            if env.get(flag) != '1'}


def service_roles(release, services=None):
    """Read and validate declared service roles from release-contract.json; never guess missing entries."""
    roles = release_contract(release).get('service_roles')
    if not isinstance(roles, dict) or not roles:
        missing = sorted(services)[0] if services else 'release-contract'
        raise ValueError('RELEASE_SERVICE_ROLE_INVALID: ' + str(missing))
    for name, role in roles.items():
        if not isinstance(name, str) or not isinstance(role, str) or not SERVICE_ROLE_RE.fullmatch(role):
            raise ValueError('RELEASE_SERVICE_ROLE_INVALID: ' + str(name))
    if services is None:
        return dict(roles)
    result = {}
    for service in services:
        if service not in roles:
            raise ValueError('RELEASE_SERVICE_ROLE_INVALID: ' + str(service))
        result[service] = roles[service]
    return result


def unit_roles(release, services, suffix=None):
    """Return {service: image_role} for every unit:<role> service in services (optionally filtered to one stage)."""
    return {name: role.split(':', 1)[1] for name, role in service_roles(release, services).items()
            if role.startswith('unit:') and (suffix is None or name.endswith('-staging') == (suffix == '-staging'))}


def image_variable(role):
    return 'PAIOS_' + role.upper().replace('-', '_') + '_IMAGE'


def image_roles(release, suffix=''):
    """Return the stage's unique release image roles (unit roles plus watchdog when declared)."""
    roles = service_roles(release)
    stage = {name: role for name, role in roles.items() if name.endswith('-staging') == (suffix == '-staging')}
    names = list(dict.fromkeys(role.split(':', 1)[1] for role in stage.values() if role.startswith('unit:')))
    if 'release-watchdog' + suffix in stage and 'watchdog' not in names:
        names.append('watchdog')
    return tuple(names)


def accepted_commit(release):
    path = Path(release) / '.release/accepted.json'
    return json.loads(path.read_text()).get('commit') if path.is_file() else None


def boundary_transition(source, target, source_commit=None):
    """One boundary authority for switch, manual rollback and the independent watchdog."""
    before, after = release_contract(source), release_contract(target)
    source_gen, target_gen = before.get('generation', 0), after.get('generation', 0)
    first, second = (before, after) if source_gen <= target_gen else (after, before)
    union = {}
    for contract in (first, second):
        for item in contract.get('boundaries', []):
            union[item['id']] = item
    boundaries = sorted(union.values(), key=lambda item: (item['at'], item['id']))
    crossed = [item for item in boundaries if source_gen < item['at'] <= target_gen]
    reverted = [item for item in boundaries if target_gen < item['at'] <= source_gen]
    if any(item.get('blocks_direct_rollback') for item in reverted):
        raise RuntimeError('DIRECT_ROLLBACK_REQUIRES_RECONCILIATION')
    required_source_commit = None
    for item in crossed:
        expected = item.get('requires_source_commit')
        if expected is not None:
            if source_commit != expected:
                raise RuntimeError('RELEASE_BOUNDARY_SOURCE_REQUIRED: ' + item['id'])
            required_source_commit = expected
    return {
        'crossed': [item['id'] for item in crossed],
        'reverted': [item['id'] for item in reverted],
        'rollback_blocked': any(item.get('blocks_direct_rollback') for item in crossed),
        'required_source_commit': required_source_commit,
    }


def timeline_contract(release):
    contract = release_contract(release)
    if contract.get('forward_only'):
        return contract['store_backup']
    return None


def timeline_observe(host, release, contract, *, backup=None, expected=None):
    """Use only the deployed Compose store and image, on host and inside the independent watchdog."""
    definition = host.definition(release)
    service = definition['services']['gateway' + host.suffix]
    config_mount = next(m for m in service['volumes'] if m['target'] == '/etc/paios/cloud.json')
    # Reuse the Gateway's loader: prepare-build deliberately retains environment expressions.
    loader = '/opt/paios/01-product-half-finished/backend/services/personal-aios-integration/src/host-configuration.ts'
    code = ("import{loadHostConfiguration}from" + json.dumps(loader) + ";"
            "let input='';for await(const chunk of process.stdin)input+=chunk;"
            "Object.assign(process.env,JSON.parse(input));"
            "const config=await loadHostConfiguration('/etc/paios/cloud.json');"
            "console.log(JSON.stringify({storage_root:config.storage_root,timeline_enabled:!!config.timeline&&config.timeline.enabled!==false}));")
    try:
        resolved = subprocess.run(['docker', 'run', '--rm', '--pull', 'never', '-i', '--network', 'none', '--read-only',
            '--mount', f"type=bind,src={config_mount['source']},dst=/etc/paios/cloud.json,readonly",
            '--entrypoint', 'node', service['image'], '--input-type=module', '-e', code],
            input=json.dumps(service['environment']), check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise RuntimeError('TIMELINE_STORAGE_CONFIG_FAILED: ' + (error.stderr or '').strip()) from error
    config = json.loads(resolved.stdout)
    storage = Path(config['storage_root'])
    target = str(storage / Path(contract['relative_path']).relative_to('central-storage'))
    mounts = [m for m in service['volumes'] if target == m['target'] or target.startswith(m['target'].rstrip('/') + '/')]
    if not mounts:
        raise RuntimeError('TIMELINE_COMPOSE_STORE_MOUNT_REQUIRED')
    mount = max(mounts, key=lambda m: len(m['target']))
    relative = target[len(mount['target']):].lstrip('/')
    source = mount['source']
    if mount['type'] == 'volume':
        source = definition['volumes'][source]['name']
        subprocess.run(['docker', 'volume', 'inspect', source], check=True, capture_output=True)
    command = ['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0',
               '--mount', f"type={mount['type']},src={source},dst=/source,readonly"]
    if backup:
        command += ['--mount', f'type=bind,src={Path(backup).parent},dst=/backup']
    import readonly_sqlite
    script = ("import json\n" + Path(readonly_sqlite.__file__).read_text()
              + 'path=Path(' + repr('/source/' + relative) + ')\n'
              + 'timeline_enabled=' + repr(config['timeline_enabled']) + '\n'
              + 'expected=' + repr(expected if backup else None) + '\n'
              + 'backup=' + repr('/backup/' + Path(backup).name if backup else None) + '\n' + """
# Only an intentionally omitted Timeline may have no store. Never skip a requested backup.
artifacts = [path, *sidecar_paths(path)]
if not timeline_enabled and backup is None and not any(p.exists() or p.is_symlink() for p in artifacts):
    print('null')
    raise SystemExit(0)
# Read without creating a missing store; backup includes committed WAL frames.
with closing(sqlite3.connect(path.as_uri() + readonly_query(path), uri=True)) as source:
    row = source.execute("SELECT value FROM meta WHERE key='schema'").fetchone()
    if row is None or row[0] is None:
        raise RuntimeError('TIMELINE_SCHEMA_UNKNOWN')
    schema = row[0]
    if expected is not None and schema != expected:
        raise RuntimeError('TIMELINE_SCHEMA_CHANGED: ' + schema)
    if backup is not None:
        # Exclusive creation protects the original recovery artifact on a repeated attempt.
        Path(backup).touch(mode=0o600, exist_ok=False)
        backup_readonly_sqlite(path, Path(backup), live=False)
print(json.dumps(schema))
""")
    try:
        result = subprocess.run(command + ['--entrypoint', 'python3', service['image'], '-c', script],
                                check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise RuntimeError('TIMELINE_SCHEMA_CHECK_FAILED: ' + (error.stderr or '').strip()) from error
    return json.loads(result.stdout)


def timeline_transition(host, source, target):
    """One schema authority for switch, manual rollback and the independent watchdog."""
    before, after = timeline_contract(source), timeline_contract(target)
    contract = before or after
    if contract is None:
        return None
    schema = timeline_observe(host, source, contract)
    source_schemas = before.get('migration_schemas', [before['schema']]) if before else []
    target_schemas = after.get('migration_schemas', [after['schema']]) if after else []
    supports_target = after is not None and (schema is None or schema in (after['target_schema'], *target_schemas))
    if schema == contract['target_schema'] and not supports_target:
        raise RuntimeError('TIMELINE_FORWARD_ONLY_ROLLBACK_BLOCKED: ' + schema)
    if schema is not None and (schema not in (contract['schema'], contract['target_schema'], *source_schemas, *target_schemas)
            or after and schema != after['target_schema'] and schema not in target_schemas):
        raise RuntimeError('TIMELINE_SCHEMA_UNSUPPORTED: ' + str(schema))
    needs_upgrade = schema is not None and after is not None and schema != after['target_schema']
    return {'schema': schema, 'contract': contract,
            'upgrade': supports_target and needs_upgrade and schema in target_schemas,
            'source_upgrades': before is not None and schema != before['target_schema'] and schema in source_schemas,
            'no_auto_rollback': supports_target and not (before and before['target_schema'] == after['target_schema'])}


def backup_timeline(host, source, candidate, transition, receipt):
    if transition and transition['upgrade']:
        identity = receipt.get('release_id') or uuid.uuid4().hex
        backup = Path(candidate) / '.release' / ('timeline-before-' + identity + '.sqlite')
        timeline_observe(host, source, transition['contract'], backup=backup, expected=transition['schema'])
        receipt['timeline_backup'] = str(backup)
