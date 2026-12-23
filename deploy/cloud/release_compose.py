# AI_NATIVE_SPEC
# role: core
# responsibility: Build release Compose command invocations, verify locally loaded rollback images, and manage the release-watchdog writer boundary.
# invariants: Resolves Compose files and env files strictly from the target release directory and validates all required unit/watchdog image IDs before rollback.
# forbidden: Do not pull remote images during rollback verification or leave conflicting writers running across Compose switches.
# entry_usage: Imported by release.py and release_watchdog.py to share Compose invocation and watchdog stop semantics.
"""The release's Compose inputs and writer boundary, shared with the watchdog."""
import os
from pathlib import Path
import subprocess
import release_migrations
from release_watchdog import compose_files, release_files


def image_id(reference):
    result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', reference],
                            capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


def check_rollback_images(release, services, *, suffix=None):
    """Verify every rollback-target unit image (and release-watchdog if defined) is loaded locally."""
    roles = release_migrations.service_roles(release, services)
    required = [name for name, role in roles.items()
                if (suffix is None or name.endswith('-staging') == (suffix == '-staging'))
                and (role.startswith('unit:') or name in ('release-watchdog', 'release-watchdog-staging'))]
    resolved = {}
    for name in required:
        ref = (services[name] or {}).get('image')
        actual = image_id(ref) if isinstance(ref, str) and ref else None
        if not actual or (ref.startswith('sha256:') and actual != ref):
            raise ValueError('ROLLBACK_IMAGE_NOT_LOADED: ' + name)
        resolved[name] = actual
    return resolved


def command(release, project, profiles, executable=('docker', 'compose')):
    files = release_files(release)
    result = [*executable, '-p', project, '--env-file', files['env_file'], '--env-file', files['public_env_file']]
    result += compose_files(files['compose'], files['env_file'])
    if (Path(release) / '.release/parity.compose.json').exists():
        result += ['-f', str(Path(release) / '.release/parity.compose.json')]
    for profile in profiles:
        result += ['--profile', profile]
    return result


def watchdog_state(host, run):
    watchdog = 'release-watchdog' + host.suffix
    stopped_watchdog = watchdog in host.definition(host.release('current'))['services']
    running_watchdog = stopped_watchdog and watchdog in run(['ps','--status','running','--services'],capture_output=True,text=True).stdout.split()
    return {'watchdog_stopped': stopped_watchdog, 'watchdog_was_running': running_watchdog}


def stop_release_watchdog(host, run, *, observed=None):
    stopped = watchdog_state(host, run) if observed is None else observed
    if stopped['watchdog_stopped']:
        run(['stop', 'release-watchdog' + host.suffix], capture_output=True)
    return stopped


def retire_watchdog(host, run):
    """Under release.lock, revoke the armed contract durably before stopping any old executable."""
    stopped = watchdog_state(host, run)
    state = host.lock_path().parent
    record = state / 'release.json'
    armed = record.read_text() if record.exists() else None
    record.unlink(missing_ok=True)
    fd = os.open(state, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    retired = {**stopped, 'armed_record': armed}
    try:
        stop_release_watchdog(host, run, observed=stopped)
        if stopped['watchdog_stopped']:
            run(['rm', '-f', 'release-watchdog' + host.suffix], capture_output=True)
    except (OSError, subprocess.CalledProcessError):
        restore_watchdog(host, run, retired)
        raise
    return retired


def restore_watchdog(host, run, retired):
    from watchdog_platform import atomic_write
    path = host.lock_path().parent / 'release.json'
    if retired['armed_record'] is not None:
        atomic_write(path, retired['armed_record'])
    else:
        path.unlink(missing_ok=True)
        fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    if retired['watchdog_was_running']:
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'release-watchdog' + host.suffix], capture_output=True)


def stop_writers(host, run, *, stop_transport=True, stop_watchdog=False, release=None, services=None):
    current = host.release('current') if release is None else Path(release)
    defined = host.definition(current)['services'] if services is None else services
    stopped = stop_release_watchdog(host, run) if stop_watchdog else {
        'watchdog_stopped': False, 'watchdog_was_running': False}
    if stop_transport and 'edge-forward' in host.config['profiles']:
        run(['stop', 'frpc'], capture_output=True)
    names = list(release_migrations.unit_roles(current, defined, suffix=host.suffix))
    if names:
        run(['stop', '-t', '120', *names], capture_output=True)
    return stopped


def retire_removed_units(host, source, target, source_run=None, *, source_services=None, target_services=None):
    """Remove stopped unit:* containers present in source but absent in target (never steady services or volumes)."""
    source_services = host.definition(source)['services'] if source_services is None else source_services
    target_services = host.definition(target)['services'] if target_services is None else target_services
    old_units = release_migrations.unit_roles(source, source_services, suffix=host.suffix)
    new_units = release_migrations.unit_roles(target, target_services, suffix=host.suffix)
    retired = sorted(set(old_units) - set(new_units))
    if retired:
        (source_run or host.runner(source))(['rm', '-f', *retired], capture_output=True)
    return retired
