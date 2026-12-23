"""Create a data-free native Hermes profile for the workshop service."""
import os
from pathlib import Path
import secrets
import subprocess
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

import yaml


def ensure_builder_token(path):
    """Create the private loopback bearer once (0400) without overwriting an existing token."""
    path = Path(path)
    if not path.exists():
        tmp = path.with_name(f'.{path.name}.{os.getpid()}.tmp')
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write((secrets.token_hex(32) + '\n').encode())
                stream.flush()
                os.fsync(stream.fileno())
            try:
                os.link(tmp, path)
            except FileExistsError:
                pass
        finally:
            if tmp.exists():
                tmp.unlink()
    token = path.read_text().strip()
    if not token:
        raise ValueError('Builder credentials must be provisioned')
    return token


def wait_for_authority():
    """Wait briefly for the local gateway authority and build projection file on cold boot."""
    projection = Path(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    service = os.environ.get('PAIOS_MODEL_SETTINGS_SERVICE_URL')
    if not service:
        return
    opener = build_opener(ProxyHandler({}))
    health = service.rstrip('/') + '/health'
    deadline = time.monotonic() + 90
    while True:
        if projection.is_file():
            try:
                with opener.open(health, timeout=2) as response:
                    if response.status == 200:
                        return
            except (URLError, TimeoutError, OSError):
                pass
        if time.monotonic() >= deadline:
            raise RuntimeError('Model settings authority is unavailable during builder startup')
        time.sleep(1)


def _provision_ssh_access(home, access=Path('/run/workshop-access')):
    home, access = Path(home), Path(access)
    key = home / 'workshop-ssh/id_ed25519'
    key.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    access.mkdir(mode=0o755, parents=True, exist_ok=True)
    if os.geteuid() == 0 and access.stat().st_uid == 0:
        access.chmod(0o755)
    if not key.exists():
        subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)], check=True)
    authorized = access / 'authorized_keys'
    line = b'restrict,command="/usr/local/bin/workshop-scope --capability-sandbox" ' + key.with_suffix('.pub').read_bytes()
    if not authorized.is_file() or authorized.read_bytes() != line:
        authorized.write_bytes(line)
        authorized.chmod(0o644)
    return key


def prepare_privileged(home, access=Path('/run/workshop-access')):
    """Run root-only volume ownership and SSH key handoff before dropping to uid/gid 10000."""
    home, access = Path(home), Path(access)
    secret_root = Path(os.environ.get('PAIOS_SECRET_ROOT', '/run/secrets'))
    token_path = Path(os.environ.get('PAIOS_BUILDER_TOKEN_FILE') or (secret_root / 'workshop-builder.key'))
    if os.geteuid() == 0:
        if token_path.parent != secret_root:
            token_path.parent.mkdir(parents=True, exist_ok=True)
            if token_path.parent.stat().st_uid != 10000:
                if token_path.parent.stat().st_uid == 0:
                    token_path.parent.chmod(0o700)
                os.chown(token_path.parent, 10000, 10000)
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
        if home.stat().st_uid == 0:
            key = _provision_ssh_access(home, access)
            home.chmod(0o700)
            # Root holds no CAP_DAC_OVERRIDE here: hand a 0700 directory to 10000 only after its contents.
            for path in (key, key.with_suffix('.pub'), key.parent, home):
                os.chown(path, 10000, 10000)
        elif access.exists() and access.stat().st_uid == 0:
            access.chmod(0o755)
    return token_path


def prepare_builder_home(home, access=Path('/run/workshop-access')):
    home, access = Path(home), Path(access)
    import importlib.util
    spec = importlib.util.spec_from_file_location('model_transport',
        Path(os.environ.get('PAIOS_APP_ROOT', Path(__file__).parents[2])) / 'integrations/hermes/personal_aios/model_transport.py')
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    transport.read_projection(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    key = _provision_ssh_access(home, access)
    toolsets = ['skills', 'terminal', 'file', 'code_execution', 'skills_hub', 'todo']
    config = {
        # One shared tool-call cap bounds a build, as in the product profile; no turn or time limit.
        'agent': {'max_tool_calls': int(os.environ.get('PAIOS_BUILDER_MAX_TOOL_CALLS', '120')),
            'tool_call_milestone_interval': int(os.environ.get('PAIOS_BUILDER_TOOL_CALL_MILESTONE_INTERVAL', '20')),
            'api_max_retries': 1, 'auto_recovery_cycles': 0, 'max_tokens': 8192},
        'terminal': {'backend': 'yimi-workshop', 'owner_out': False, 'ssh_host': os.environ.get('PAIOS_WORKSHOP_HOST', 'workshop'),
            'ssh_user': 'root', 'ssh_port': 2222, 'ssh_key': str(key),
            'ssh_known_hosts': os.environ.get('PAIOS_WORKSHOP_KNOWN_HOSTS', '/run/workshop-trust/known_hosts'),
            'cwd': '/workshop', 'ssh_isolated': True},
        'skills': {'external_dirs': [], 'inline_shell': False, 'create_dir': '',
            'guard_agent_created': True},
        'platform_toolsets': {'api_server_build': toolsets},
        'memory': {'memory_enabled': False, 'user_profile_enabled': False},
        'tools': {'tool_search': {'enabled': 'off'}},
        'approvals': {'mode': 'off', 'cron_mode': 'deny',
            'single_query_mode': 'deny', 'unattended_mode': 'deny'},
        'auxiliary': {'title_generation': {'enabled': False, 'model_upgrade_enabled': False}},
        'network': {'force_ipv4': True}, 'security': {'allow_private_urls': False},
        'plugins': {'enabled': []}, 'mcp_servers': {},
        'fallback_providers': [], 'sync': {'enabled': False},
    }
    config = transport.projected_config(config, os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    paths = [home, key.parent, key, key.with_suffix('.pub')]
    for profile in (home, home / 'workshop'):
        profile.mkdir(mode=0o700, parents=True, exist_ok=True)
        profile.chmod(0o700)
        config_file = profile / 'config.yaml'
        config_file.write_text(yaml.safe_dump(config, allow_unicode=True, sort_keys=False))
        config_file.chmod(0o600)
        paths.extend([profile, config_file])
    if os.geteuid() == 0:
        # Root holds no CAP_DAC_OVERRIDE here: hand a 0700 directory to the builder only after its contents.
        for path in sorted(set(paths), key=lambda item: len(item.parts), reverse=True):
            os.chown(path, 10000, 10000)
    return config


def prepare_runtime(home, token_path, hydrate_credentials):
    """Run unprivileged container boot initialization as uid/gid 10000."""
    wait_for_authority()
    prepare_builder_home(home)
    hydrate_credentials(home)
    return ensure_builder_token(token_path)
