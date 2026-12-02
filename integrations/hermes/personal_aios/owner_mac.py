"""Resolve paired owner-Mac SSH targets and open isolated SSH environments."""
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import sys
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def _ensure_hermes_path():
    source = os.environ.get('PAIOS_HERMES_SOURCE', '/opt/hermes')
    if source not in sys.path:
        sys.path.insert(0, source)


def __getattr__(name):
    if name == 'SSHEnvironment':
        _ensure_hermes_path()
        from tools.environments.ssh import SSHEnvironment
        globals()['SSHEnvironment'] = SSHEnvironment
        return SSHEnvironment
    raise AttributeError(f'module {__name__!r} has no attribute {name!r}')


def _lazy(name):
    return globals()[name] if name in globals() else __getattr__(name)


@dataclass(frozen=True)
class SshTarget:
    """Resolved owner-Mac SSH configuration and session-free command."""

    binding: dict
    host: str
    user: str
    port: int
    cwd: str
    key_path: str
    command: tuple[str, ...]


class OwnerMacUnbound(RuntimeError):
    """The platform bound no paired Mac for this call, so nothing reached the Mac; `code` says why."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def resolve(context, device_id, read_only=False):
    port = os.environ['PAIOS_INTEGRATION_PORT']
    token = Path('/run/secrets/hermes-internal.key').read_text().strip()
    request = Request(f'http://127.0.0.1:{port}/internal/owner-mac/resolve',
        data=json.dumps({'_context': context, **({'device_id': device_id} if device_id else {}),
                         **({'read_only': True} if read_only else {})}).encode(),
        headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
    try:
        with urlopen(request, timeout=10) as response:
            binding = json.load(response)
    except HTTPError as error:
        # The platform's typed refusal (paused/unpaired Mac, several Macs, no owner run), not a Mac transport fault.
        try:
            code = json.loads(error.read(4096)).get('error_code')
        except (ValueError, AttributeError, OSError):
            code = None
        raise OwnerMacUnbound(code if isinstance(code, str) and re.fullmatch(r'[A-Z0-9_]{1,100}', code)
                              else f'OWNER_MAC_RESOLVE_HTTP_{error.code}') from None
    except (URLError, TimeoutError, ConnectionError) as error:
        raise OwnerMacUnbound('OWNER_MAC_RESOLVE_UNAVAILABLE') from error
    if not re.fullmatch(r'[A-Za-z0-9_-]+', binding['device_id']):
        raise ValueError('Invalid paired device ID')
    return binding


def prepare_ssh(context, device_id, read_only=False) -> SshTarget:
    binding = resolve(context, device_id, read_only=True) if read_only else resolve(context, device_id)
    root = Path(os.environ.get('PAIOS_OWNER_MAC_ROOT', '/run/owner-mac')) / binding['device_id']
    alias = 'owner-mac-' + binding['device_id']
    ssh_home = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.ssh'
    configs = ssh_home / 'paios-owner-mac'
    ssh_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    configs.mkdir(mode=0o700, exist_ok=True)
    host_config = configs / (binding['device_id'] + '.conf')
    temporary = configs / ('.' + uuid.uuid4().hex)
    known_hosts = ('v=$(/usr/bin/ssh-keygen -F "$1" -f "$2") && '
                   'echo "$v" | /usr/bin/ssh-keygen -l -f /dev/stdin >/dev/null && echo "$v"')
    temporary.write_text(f'Host {alias}\n'
        f'    HostName {shlex.quote(os.environ.get("PAIOS_OWNER_MAC_HOST", "127.0.0.1"))}\n'
        f'    HostKeyAlias {alias}\n'
        '    UserKnownHostsFile /dev/null\n    GlobalKnownHostsFile /dev/null\n'
        f'    KnownHostsCommand /bin/sh -c {shlex.quote(known_hosts)} -- {alias} {shlex.quote(str(root / "known_hosts"))}\n'
        '    IdentitiesOnly yes\n    IdentityAgent none\n    ForwardAgent no\n')
    temporary.replace(host_config)
    include = f'Include {shlex.quote(str(configs / "*.conf"))}\nHost *\n'
    footer = '\nMatch originalhost owner-mac-*\n    SendEnv -*\nMatch all\n'
    config_file = (ssh_home / 'config').resolve()
    lock = os.open(configs / '.config.lock', os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(lock, 'r+') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        old = config_file.read_text() if config_file.exists() else ''
        config = old if old.startswith(include) else include + old
        config = config if config.endswith(footer) else config + footer
        if config != old:
            temporary = config_file.with_name('.' + uuid.uuid4().hex)
            fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'w') as output:
                output.write(config)
            if config_file.exists():
                temporary.chmod(stat.S_IMODE(config_file.stat().st_mode))
            temporary.replace(config_file)
    key_path = str(root / 'client_key')
    port = binding['visitor_port']
    user = binding['ssh_user']
    command = (
        'ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
        *(['-p', str(port)] if port != 22 else []),
        '-i', key_path, f'{user}@{alias}',
    )
    return SshTarget(binding=binding, host=alias, user=user, port=port,
                     cwd=binding['home'], key_path=key_path, command=command)


@contextmanager
def environment(context, device_id, read_only=False):
    target = prepare_ssh(context, device_id, read_only=read_only)
    env = _lazy('SSHEnvironment')(host=target.host,
        user=target.user, port=target.port, cwd=target.cwd,
        key_path=target.key_path, probe_only=True, sync_files=False, persistent=False)
    try:
        env.init_session()
        yield env
    finally:
        env.cleanup()
