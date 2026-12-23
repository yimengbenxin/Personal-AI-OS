# AI_NATIVE_SPEC
# role: infra
# responsibility: Resolve deployed release storage roots, bind/volume mountpoints, worker commands, and credentials from Compose authority.
# invariants: Enforces RESET_ID matching and resolves bind/named Docker volume host paths strictly from the active Compose definition.
# forbidden: Do not hardcode host volume paths outside Compose authority or expose raw credentials in logs.
# entry_usage: Imported by release_data_reset.py and reset tooling to construct host settings for planning and deletion.
"""Resolve the deployed release's stores and credentials from its Compose authority."""
import json
from pathlib import Path
from string import Template
import subprocess
from urllib.parse import urlsplit

from data_reset_cold import Cold
from data_reset_history import SELECTIVE_ROOTS
from data_reset_policy import RESET_ID, appearance_directory, require
from data_reset_postgres import Postgres


def run_worker(settings, request):
    """The release image's voiceprint worker, offline; mixed files and their stages live inside the owner mount."""
    return subprocess.run(settings['voice_command'], input=json.dumps(request), text=True, capture_output=True)


def volume_source(definition, mount):
    volume = definition['volumes'][mount['source']]
    options = volume.get('driver_opts', {})
    if options.get('type') == 'none' and 'bind' in options.get('o', '').split(','):
        # Docker unmounts a local bind volume on stop: its _data can then be an empty stub.
        return Path(options['device']).resolve(strict=True)
    result = subprocess.run(['docker','volume','inspect','--format','{{.Mountpoint}}',volume['name']],
                            check=True,capture_output=True,text=True)
    return Path(result.stdout.strip()).resolve(strict=True)

def settings(host, release):
    spec = host.config['data_reset']
    require(spec['id'] == RESET_ID, 'RESET_ID_REQUIRED')
    definition, suffix = host.definition(release), host.suffix
    services = definition['services']
    gateway = services['gateway' + suffix]
    # Avatar looks are kept where the Gateway is configured to store them, when that is inside the owner data.
    appearance = appearance_directory(gateway.get('environment', {}).get('PAIOS_APPEARANCE_IMAGE_DIR') or '',
                                      gateway.get('volumes', []))

    def source(service, target):
        candidates=[m for m in services[service + suffix]['volumes'] if target == m['target'] or target.startswith(m['target'].rstrip('/')+'/')]
        mount=max(candidates,key=lambda m:len(m['target']))
        tail=target[len(mount['target']):].lstrip('/')
        if mount['type'] == 'bind':
            return str((Path(mount['source']) / tail).resolve(strict=True))
        return str((volume_source(definition,mount)/tail).resolve(strict=True))

    roots = {'owner': source('gateway', '/var/lib/paios'), 'hermes': source('hermes', '/opt/data'),
             'errands': source('gateway', '/var/lib/paios/state/errands'),
             'models': source('gateway', '/var/lib/paios/central-storage/model-settings'),
             'projections': source('gateway', '/var/lib/paios/model-projections'),
             'secrets': str(Path(source('gateway', '/run/secrets/model-settings-master.key')).parent)}
    for role, service, target in [('core','gateway','/var/lib/paios/core-profile/memories'),
                                 ('desktop_in','gateway','/var/lib/paios/desktop-in'),
                                 ('desktop_out','gateway','/var/lib/paios/desktop-out'),
                                 ('release_spool','hermes','/srv/release-spool')]:
        if any(m['target'] == target for m in services[service + suffix]['volumes']):
            roots[role] = source(service, target)
    roots['release_dumps'] = str(host.root.resolve(strict=True))
    snapshots = Path(spec.get('snapshot_settings', '/etc/paios/staging-snapshot-production.json'))
    if snapshots.exists():
        snapshot_spec = json.loads(snapshots.read_text())
        roots['snapshot_spool'] = str(Path(snapshot_spec['spool']).resolve(strict=True))
    state = host.lock_path().parent / 'data-reset'
    state.mkdir(mode=0o700, exist_ok=True)
    baselines = [*spec.get('baselines', []), source('gateway','/opt/models'), source('workshop','/workshop'),
                 source('workshop','/srv/workshop-snapshots'), source('workshop','/var/lib/workshop-ssh'), source('hermes','/run/workshop-access')]
    worker = '/opt/paios/01-product-half-finished/backend/services/personal-aios-integration/tools/data-reset-voiceprint.ts'
    command = ['docker', 'run', '--rm', '-i', '--network', 'none', '--read-only', '--user', '0:0', '--entrypoint', 'node']
    for role, root in roots.items():
        if role in ('release_dumps','snapshot_spool'):
            continue
        command += ['-v', root + ':' + root + (':ro' if root == roots['secrets'] else ':rw')]
    command += ['-v', str(state)+':'+str(state), '-e', 'TMPDIR='+str(state)]
    for baseline in baselines:
        command += ['-v', baseline+':'+baseline+':ro']
    command += [gateway['image'], worker]
    result = {**spec, 'roots': roots, 'voice_command': command, 'state_dir': str(state), 'appearance_images': appearance,
              'release': str(Path(release).resolve())}  # the release that runs the reset (keep snapshot lifetime)
    result['baselines'] = baselines
    result['guard_paths'] = [roots['owner'], str(state), source('postgres','/var/lib/postgresql')]
    # The one list of what no host-tree deletion may touch (the kit's host path check reads it). A selective root
    # (release_dumps is the release root itself) is cleared file by file and is not in it; releases/ is.
    result['selective_roots'] = {role: path for role, path in roots.items() if role in SELECTIVE_ROOTS}
    result['protected'] = sorted({*(path for role, path in roots.items() if role not in SELECTIVE_ROOTS), str(state),
                                  str(host.root.resolve(strict=True) / 'releases'), *baselines, *result['guard_paths']})
    if snapshots.exists():
        result['snapshot_lock'] = snapshot_spec['lock']
    Path(result['state_dir']).mkdir(mode=0o700, exist_ok=True)
    config = json.loads(Template(Path(source('gateway', '/etc/paios/cloud.json')).read_text()).substitute(gateway['environment']))
    cold = config.get('archive_tiering', {}).get('cold')
    if cold:
        # Reuse the existing host-loopback OpenList archive port; no new endpoint or credential is introduced.
        ports = services['cold-webdav' + suffix]['ports']
        port = next(p for p in ports if int(p['target']) == 5244 and p.get('host_ip') == '127.0.0.1')
        result['cold'] = {**cold, 'url': 'http://127.0.0.1:' + str(port['published']) + urlsplit(cold['url']).path,
                          'password_file': source('gateway', cold['password_file'])}
    return result


def postgres(host, release):
    service = 'postgres' + host.suffix
    pg = host.definition(release)['services'][service]
    from release_compose import command
    prefix = command(release, host.config['project'], host.config['profiles']) + ['exec', '-T', service]
    arguments = ['--port', pg['command'][pg['command'].index('-p') + 1],
                 '--username', pg['environment']['POSTGRES_USER'], '--dbname', pg['environment']['POSTGRES_DB']]
    return Postgres.local(prefix, arguments)


def context(host, release, cold=True):
    """cold=False keeps the cold tier entirely out of the operation: it is neither listed nor touched."""
    value = settings(host, release)
    require(not cold or value.get('cold'), 'RESET_COLD_NOT_CONFIGURED')
    return value, postgres(host, release), Cold(value['cold']) if cold else None
