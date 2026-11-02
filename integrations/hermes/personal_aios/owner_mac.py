"""Expose Hermes native SSH and file operations for the authenticated owner's Mac."""
import base64
from contextlib import contextmanager
from dataclasses import asdict
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import sys
import time
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from mcp.server import MCPServer

sys.path.insert(0, os.environ.get('PAIOS_HERMES_SOURCE', '/opt/hermes'))
from hermes_constants import get_hermes_home
from tools.environments.ssh import SSHEnvironment
from tools.file_operations import ShellFileOperations


MAX_COPY = 25 * 1024 * 1024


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


@contextmanager
def environment(context, device_id, read_only=False):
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
    env = SSHEnvironment(host=alias,
        user=binding['ssh_user'], port=binding['visitor_port'], cwd=binding['home'],
        key_path=str(root / 'client_key'), probe_only=True, sync_files=False, persistent=False)
    try:
        env.init_session()
        yield env
    finally:
        env.cleanup()


def create_server(observe=False):
    mcp = MCPServer('owner_mac')

    @mcp.tool()
    def exec(command: str, context: dict, device_id: str = '', cwd: str = '', timeout: int = 60) -> dict:
        """Run a shell command on the paired owner Mac. Specify device_id when several Macs are active."""
        if not 1 <= timeout <= 300:
            raise ValueError('timeout must be between 1 and 300 seconds')
        with environment(context, device_id) as env:
            return env.execute(command, cwd=cwd, timeout=timeout, bounded_capture=True)

    @mcp.tool()
    def read(path: str, context: dict, device_id: str = '', offset: int = 1, limit: int = 2000) -> dict:
        """Read a text file on the paired owner Mac using native Hermes file operations."""
        with (environment(context, device_id, read_only=True) if observe else environment(context, device_id)) as env:
            return asdict(ShellFileOperations(env).read_file(path, offset=offset, limit=limit))

    @mcp.tool()
    def write(path: str, content: str, context: dict, device_id: str = '') -> dict:
        """Write a text file on the paired owner Mac with the owner's account permissions."""
        with environment(context, device_id) as env:
            return asdict(ShellFileOperations(env).write_file(path, content))

    @mcp.tool()
    def fetch(path: str, context: dict, device_id: str = '') -> dict:
        """Copy a file (at most 25 MB) from the paired owner Mac into this cloud host; returns the cloud path for
        native tools such as vision_analyze. The bytes never pass through the conversation."""
        with (environment(context, device_id, read_only=True) if observe else environment(context, device_id)) as env:
            done = env.execute(f'test -f {shlex.quote(path)} && head -c {MAX_COPY + 1} < {shlex.quote(path)} | base64', timeout=120)
        if done['returncode'] != 0:
            raise RuntimeError(done['output'][-500:])
        data = base64.b64decode(done['output'])
        if len(data) > MAX_COPY:
            raise ValueError('file larger than 25 MB')
        # vision_analyze reads host files only under Hermes media cache roots when the terminal backend is remote.
        folder = Path(os.environ.get('PAIOS_OWNER_MAC_FILES') or get_hermes_home() / 'cache/owner-mac')
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        for old in folder.iterdir():
            if old.stat().st_mtime < time.time() - 86400:
                old.unlink(missing_ok=True)
        local = folder / f'{uuid.uuid4().hex[:12]}-{Path(path).name}'
        local.write_bytes(data)
        return {'path': str(local), 'bytes': len(data)}

    @mcp.tool()
    def put(source: str, path: str, context: dict, device_id: str = '') -> dict:
        """Copy a cloud file (at most 25 MB) to an absolute path on the paired owner Mac."""
        with open(source, 'rb', opener=lambda name, flags: os.open(name, flags | os.O_NONBLOCK)) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ValueError('source must be a regular file')
            if info.st_size > MAX_COPY:
                raise ValueError('file larger than 25 MB')
            data = stream.read(MAX_COPY + 1)
        if len(data) > MAX_COPY:
            raise ValueError('file larger than 25 MB')
        with environment(context, device_id) as env:
            # Native SSH streams stdin; no on-disk base64 copy survives an interrupted call or process exit.
            done = env.execute(f'base64 -D > {shlex.quote(path)} && stat -f %z {shlex.quote(path)}',
                               stdin_data=base64.b64encode(data).decode(), timeout=120)
        if done['returncode'] != 0 or done['output'].strip() != str(len(data)):
            raise RuntimeError(done['output'][-500:])
        return {'path': path, 'bytes': len(data)}

    return mcp


if __name__ == '__main__':
    os.environ.pop('HERMES_WRITE_SAFE_ROOT', None)
    create_server().run('stdio')
