"""The release's Compose inputs and writer boundary, shared with the watchdog."""
import os
from pathlib import Path
import subprocess
from release_watchdog import compose_files, release_files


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


def stop_writers(host, run, *, stop_transport=True, stop_watchdog=False):
    stopped = stop_release_watchdog(host, run) if stop_watchdog else {
        'watchdog_stopped': False, 'watchdog_was_running': False}
    if stop_transport and 'edge-forward' in host.config['profiles']:
        run(['stop', 'frpc'], capture_output=True)
    suffix = host.suffix
    names = ['gateway', 'hermes', 'workshop', 'workshop-link']
    if 'task-watchdog' + suffix in host.definition(host.release('current'))['services']:
        names.append('task-watchdog')
    run(['stop', '-t', '120', *[name + suffix for name in names]], capture_output=True)
    return stopped
