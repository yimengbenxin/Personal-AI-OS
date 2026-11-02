"""Pairing selection, native SSH contract and cleanup at the owner Mac boundary."""
import importlib.util
import json
import asyncio
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time
import tracemalloc
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

ROOT = Path(__file__).parents[2]
PUBLIC_IDS = {'session_id': 'native-session', 'task_id': 'native-task', 'turn_id': 'native-turn',
              'tool_call_id': 'native-call', 'api_request_id': 'native-attempt'}


def load(name):
    qualified = 'integrations.hermes.personal_aios.' + name
    spec = importlib.util.spec_from_file_location(qualified, ROOT / 'integrations/hermes/personal_aios' / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_live_device_selection_and_cleanup_after_remote_failure(monkeypatch, tmp_path):
    import inspect
    worker = load('owner_mac')
    context = {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}
    resolver = Mock(side_effect=[dict(device_id='mac_a', ssh_user='alice', home='/Users/alice', visitor_port=22001),
                                PermissionError('pair revoked')])
    monkeypatch.setattr(worker, 'resolve', resolver)
    monkeypatch.setenv('PAIOS_OWNER_MAC_ROOT', str(tmp_path))
    monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
    native_signature = inspect.signature(worker.SSHEnvironment)
    env = Mock()
    factory = Mock(return_value=env)
    monkeypatch.setattr(worker, 'SSHEnvironment', factory)
    with pytest.raises(RuntimeError, match='remote interrupted'):
        with worker.environment(context, 'mac_a'):
            raise RuntimeError('remote interrupted')
    env.cleanup.assert_called_once()
    env.init_session.assert_called_once()
    options = factory.call_args.kwargs
    native_signature.bind(**options)
    assert options['user'] == 'alice' and options['cwd'] == '/Users/alice'
    assert options['host'] == 'owner-mac-mac_a'
    assert options['sync_files'] is False and options['persistent'] is False and options['probe_only'] is True
    with pytest.raises(PermissionError):
        with worker.environment(context, 'mac_a'):
            pytest.fail('revoked device must never open SSH')
    assert factory.call_count == 1
    assert resolver.call_args.args == (context, 'mac_a')


def test_owner_mac_native_ssh_connections_are_not_shared(monkeypatch, tmp_path):
    from tools.environments import ssh as native
    worker = load('owner_mac')
    monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
    monkeypatch.setattr(worker, 'resolve', lambda *_: dict(device_id='mac_a', ssh_user='alice',
                                                           home='/Users/alice', visitor_port=22001))
    monkeypatch.setenv('PAIOS_OWNER_MAC_ROOT', str(tmp_path))
    monkeypatch.setattr(native.tempfile, 'gettempdir', lambda: str(tmp_path))
    monkeypatch.setattr(native.SSHEnvironment, 'init_session', lambda self: None)
    commands = []
    monkeypatch.setattr(native, 'run_capture', lambda command, timeout: commands.append(command) or
                        SimpleNamespace(returncode=0, stdout='', stderr=''))
    with worker.environment({}, 'mac_a'):
        with worker.environment({}, 'mac_a'):
            pass
    paths = [next(arg for arg in command if arg.startswith('ControlPath=')) for command in commands]
    assert len(paths) == 2 and paths[0] != paths[1]


def test_concurrent_mac_bindings_keep_each_pinned_ssh_configuration(monkeypatch, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    worker = load('owner_mac')
    monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
    monkeypatch.setattr(worker, 'resolve', lambda _, device: dict(device_id=device, ssh_user='alice',
                                                                   home='/Users/alice', visitor_port=22001))
    monkeypatch.setattr(worker, 'SSHEnvironment', Mock(side_effect=lambda **_: Mock()))
    monkeypatch.setenv('PAIOS_OWNER_MAC_ROOT', str(tmp_path))
    def connect(device):
        with worker.environment({}, device):
            pass
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(connect, ('mac_a', 'mac_b')))
    config = tmp_path / 'home/.ssh/config'
    for device in ('mac_a', 'mac_b'):
        options = subprocess.run(['ssh', '-G', '-F', str(config), 'owner-mac-' + device],
                                 check=True, capture_output=True, text=True).stdout
        assert 'hostkeyalias owner-mac-' + device + '\n' in options
        assert str(tmp_path / device / 'known_hosts') in options


def test_owner_mac_ssh_rejects_wrong_or_missing_pin_and_never_forwards_credentials(monkeypatch, tmp_path):
    import pwd
    sshd = shutil.which('sshd') or ('/usr/sbin/sshd' if Path('/usr/sbin/sshd').exists() else None)
    if not sshd:
        pytest.skip('OpenSSH server is unavailable')
    for name in ('server', 'other'):
        subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(tmp_path / name)],
                       check=True, capture_output=True)
    mac = tmp_path / 'mac_a'
    mac.mkdir()
    subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(mac / 'client_key')],
                   check=True, capture_output=True)
    (tmp_path / 'authorized').write_bytes((mac / 'client_key.pub').read_bytes())
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    server_config = tmp_path / 'sshd_config'
    server_config.write_text(f'Port {port}\nListenAddress 127.0.0.1\nHostKey {tmp_path}/server\n'
                             f'PidFile {tmp_path}/pid\nAuthorizedKeysFile {tmp_path}/authorized\n'
                             'StrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n'
                             'UsePAM no\nAcceptEnv CLIENT_SECRET OWNER_SECRET\nLogLevel ERROR\n')
    server = subprocess.Popen([sshd, '-D', '-e', '-f', str(server_config)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        time.sleep(0.5)
        if server.poll() is not None:
            pytest.skip('OpenSSH server cannot start without system privileges')
        worker = load('owner_mac')
        user = pwd.getpwuid(os.getuid()).pw_name
        monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
        monkeypatch.setattr(worker, 'resolve', lambda *_: dict(device_id='mac_a', ssh_user=user,
                                                               home='/Users/alice', visitor_port=port))
        monkeypatch.setattr(worker, 'SSHEnvironment', Mock(return_value=Mock()))
        monkeypatch.setenv('PAIOS_OWNER_MAC_ROOT', str(tmp_path))
        config = tmp_path / 'home/.ssh/config'
        config.parent.mkdir(parents=True)
        config.write_text('Host *\n    ForwardAgent yes\n    SendEnv OWNER_SECRET\n')
        with worker.environment({}, 'mac_a'):
            pass
        ordinary = subprocess.run(['ssh', '-G', '-F', str(config), 'unrelated-host'],
                                  check=True, capture_output=True, text=True).stdout
        assert 'forwardagent yes\n' in ordinary and 'sendenv OWNER_SECRET\n' in ordinary
        ssh = ['ssh', '-F', str(config), '-o', 'StrictHostKeyChecking=accept-new',
               '-o', 'ControlMaster=auto', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3',
               '-o', 'SendEnv=CLIENT_SECRET', '-i', str(mac / 'client_key'), '-p', str(port),
               user + '@owner-mac-mac_a']
        options = subprocess.run(ssh[:1] + ['-G'] + ssh[1:], check=True, capture_output=True, text=True).stdout
        assert 'forwardagent no\n' in options and '\nsendenv ' not in options
        known = tmp_path / 'mac_a/known_hosts'
        def connect(key):
            known.write_text('owner-mac-mac_a ' + ' '.join((tmp_path / (key + '.pub')).read_text().split()[:2]) + '\n')
            return subprocess.run(ssh + ['/usr/bin/env'], capture_output=True, text=True, timeout=5,
                                  env={**os.environ, 'CLIENT_SECRET': 'synthetic', 'OWNER_SECRET': 'synthetic'})
        wrong = connect('other')
        assert wrong.returncode != 0 and 'REMOTE HOST IDENTIFICATION HAS CHANGED' in wrong.stderr
        known.write_text('owner-mac-mac_a ssh-ed25519 invalid\n')
        malformed = subprocess.run(ssh + ['true'], capture_output=True, text=True, timeout=5)
        assert malformed.returncode != 0
        correct = connect('server')
        assert correct.returncode == 0
        assert not any(name in correct.stdout for name in ('CLIENT_SECRET=', 'OWNER_SECRET=', 'SSH_AUTH_SOCK='))
        known.unlink()
        missing = subprocess.run(ssh + ['true'], capture_output=True, text=True, timeout=5)
        assert missing.returncode != 0 and 'KnownHostsCommand' in missing.stderr
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait(timeout=5)


@pytest.mark.parametrize('failure,code', [
    (409, 'OWNER_MAC_UNAVAILABLE'), (403, 'OWNER_MAC_OWNER_REQUIRED'), (500, None), ('unreachable', None)])
def test_resolve_reports_the_platforms_typed_refusal_not_a_transport_fault(monkeypatch, failure, code):
    from io import BytesIO
    from urllib.error import HTTPError, URLError
    worker = load('owner_mac')
    monkeypatch.setenv('PAIOS_INTEGRATION_PORT', '19661')
    monkeypatch.setattr(worker, 'Path', lambda path: SimpleNamespace(read_text=lambda: 'fixture-token'))
    def refuse(request, timeout):
        if failure == 'unreachable':
            raise URLError(ConnectionRefusedError())
        body = json.dumps({'error_code': code} if code else {'detail': 'secret-bearing text'}).encode()
        raise HTTPError(request.full_url, failure, 'refused', {}, BytesIO(body))
    monkeypatch.setattr(worker, 'urlopen', refuse)
    with pytest.raises(worker.OwnerMacUnbound) as raised:
        worker.resolve({'run_id': 'run'}, '', read_only=True)
    expected = code or ('OWNER_MAC_RESOLVE_UNAVAILABLE' if failure == 'unreachable' else 'OWNER_MAC_RESOLVE_HTTP_500')
    assert raised.value.code == str(raised.value) == expected
    monkeypatch.delenv('PAIOS_INTEGRATION_PORT')
    with pytest.raises(KeyError):
        worker.resolve({'run_id': 'run'}, '')  # a deployment defect stays itself


def test_hook_uses_platform_context_and_blocks_when_context_authority_fails(monkeypatch):
    hook_module = load('owner_mac_tools')
    context = {'run_id': 'admitted-run', 'session_id': 'native-session', 'tool_call_id': 'native-call'}
    calls = []
    provider = SimpleNamespace(capability_tools=(), owner_mac_enabled=False,
        _gateway_request=lambda operation, body: calls.append((operation, body)) or {
            'context': context, 'scope': 'owner', 'grant_toolsets': [], 'is_child': False})
    ctx = SimpleNamespace(register_hook=Mock(), register_tool=Mock())
    hook_module.register(ctx, provider)
    hook = ctx.register_hook.call_args.args[1]
    args = {'command': 'pwd', 'device_id': 'selected', 'context': {'run_id': 'spoof'}}
    result = hook('mcp__owner_mac__exec', args, **PUBLIC_IDS)
    assert result['args'] == {**args, 'context': context}
    assert calls == [('tool-context', PUBLIC_IDS)]
    alias = hook('computer_use', args, **PUBLIC_IDS)
    assert alias['args']['context'] == context
    assert calls[-1] == ('tool-context', PUBLIC_IDS)
    provider._gateway_request = Mock(side_effect=RuntimeError('authority unavailable'))
    assert hook('mcp__owner_mac__write', args, **PUBLIC_IDS)['action'] == 'block'
    assert hook('computer_use', args, **PUBLIC_IDS)['action'] == 'block'
    assert hook('mcp__other__exec', args) is None


def test_mac_android_uses_the_same_native_run_binding(monkeypatch):
    hook_module = load('owner_mac_tools')
    context = {'run_id': 'bound-run', 'session_id': 'native-session', 'tool_call_id': 'native-call'}
    calls = []
    provider = SimpleNamespace(capability_tools=(), owner_mac_enabled=False,
        _gateway_request=lambda operation, body: calls.append((operation, body)) or {
            'context': context, 'scope': 'owner', 'grant_toolsets': [], 'is_child': False})
    ctx = SimpleNamespace(register_hook=Mock(), register_tool=Mock())
    hook_module.register(ctx, provider)
    hook = ctx.register_hook.call_args.args[1]
    monkeypatch.setenv('PAIOS_PHONE_PROVIDER', 'mac-android')
    ids = {**PUBLIC_IDS, 'session_id': 'phone-session'}
    for name in ('phone_task', 'phone_status', 'phone_start', 'phone_control_link'):
        for tool in (name, 'mcp__phone__' + name):
            result = hook(tool, {'context': {'run_id': 'spoof'}}, **ids)
            assert result['args']['context'] == context
    monkeypatch.setenv('PAIOS_PHONE_PROVIDER', 'off')
    assert hook('mcp__phone__phone_status', {}) is None
    assert len(calls) == 8 and all(call == ('tool-context', ids) for call in calls)


@pytest.mark.asyncio
async def test_mcp_server_publishes_invocable_tools(monkeypatch):
    from contextlib import contextmanager
    worker = load('owner_mac')
    env = Mock()
    env.execute.return_value = {'output': '/Users/alice', 'returncode': 0}
    @contextmanager
    def environment(context, device_id):
        assert context == {'run_id': 'bound'} and device_id == 'mac_a'
        yield env
    monkeypatch.setattr(worker, 'environment', environment)
    server = worker.create_server()
    schemas = await server.list_tools()
    assert {t.name for t in schemas} == {'exec', 'read', 'write', 'fetch', 'put'}
    result = await server.call_tool('exec', {'command': 'pwd', 'context': {'run_id': 'bound'}, 'device_id': 'mac_a'})
    assert not result.is_error
    assert json.loads(result.content[0].text) == {'output': '/Users/alice', 'returncode': 0}
    env.execute.assert_called_once_with('pwd', cwd='', timeout=60, bounded_capture=True)


@pytest.mark.asyncio
async def test_files_cross_without_entering_the_conversation(monkeypatch, tmp_path):
    import base64
    from contextlib import contextmanager
    worker = load('owner_mac')
    png = bytes(range(256)) * 40
    env = Mock()
    env.execute.side_effect = [{'output': base64.b64encode(png).decode() + '\n', 'returncode': 0},
                               {'output': '', 'returncode': 1},
                               {'output': f'{len(png)}\n', 'returncode': 0}]
    @contextmanager
    def environment(context, device_id):
        yield env
    monkeypatch.setattr(worker, 'environment', environment)
    monkeypatch.setenv('PAIOS_OWNER_MAC_FILES', str(tmp_path / 'in'))
    files = Mock()
    files.return_value.write_file.return_value = SimpleNamespace(error=None)
    monkeypatch.setattr(worker, 'ShellFileOperations', files)
    server = worker.create_server()
    got = json.loads((await server.call_tool('fetch', {'path': '/tmp/w x.png', 'context': {}})).content[0].text)
    assert Path(got['path']).read_bytes() == png and got['bytes'] == len(png) and got['path'].endswith('-w x.png')
    assert "test -f '/tmp/w x.png'" in env.execute.call_args_list[0].args[0]
    with pytest.raises(Exception):
        await server.call_tool('fetch', {'path': '/tmp/missing.png', 'context': {}})
    source = tmp_path / 'r.xlsx'
    source.write_bytes(png)
    sent = json.loads((await server.call_tool('put', {'source': str(source), 'path': '/Users/a/r.xlsx', 'context': {}})).content[0].text)
    assert sent == {'path': '/Users/a/r.xlsx', 'bytes': len(png)}
    assert base64.b64decode(env.execute.call_args.kwargs['stdin_data']) == png
    files.assert_not_called()


@pytest.mark.asyncio
async def test_put_rejects_oversized_source_before_allocating_contents(monkeypatch, tmp_path):
    worker = load('owner_mac')
    monkeypatch.setattr(worker, 'MAX_COPY', 1024)
    source = tmp_path / 'oversized'
    with source.open('wb') as stream:
        stream.truncate(4 * 1024 * 1024)
    server = worker.create_server()
    tracemalloc.start()
    try:
        with pytest.raises(Exception, match='larger than'):
            await server.call_tool('put', {'source': str(source), 'path': '/tmp/unused', 'context': {}})
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 1024 * 1024, 'rejected source must not be allocated in full'


def test_put_rejects_fifo_without_waiting_for_a_writer(tmp_path):
    worker = load('owner_mac')
    source = tmp_path / 'fifo'
    os.mkfifo(source)
    finished = threading.Event()
    errors = []
    async def call():
        try:
            await worker.create_server().call_tool('put', {
                'source': str(source), 'path': '/tmp/unused', 'context': {}})
        except Exception as error:
            errors.append(error)
        finally:
            finished.set()
    thread = threading.Thread(target=lambda: asyncio.run(call()), daemon=True)
    thread.start()
    try:
        assert finished.wait(2), 'opening a FIFO must not wait for a writer'
        assert len(errors) == 1
        assert 'regular file' in str(errors[0])
    finally:
        if not finished.is_set():
            writer = os.open(source, os.O_WRONLY | os.O_NONBLOCK)
            os.close(writer)
        thread.join(timeout=2)


@pytest.mark.asyncio
@pytest.mark.parametrize('interrupted', [False, True])
async def test_put_streams_native_stdin_without_leaving_a_stage(monkeypatch, tmp_path, interrupted):
    from contextlib import contextmanager
    worker = load('owner_mac')
    data = bytes(range(256)) * 64
    source, destination = tmp_path / 'source', tmp_path / 'owner' / 'binary file'
    source.write_bytes(data)
    destination.parent.mkdir()
    destination.write_bytes(b'previous')
    def execute(command, timeout, stdin_data=None):
        if interrupted:
            raise ConnectionError('fixture lost RPC')
        assert command.startswith('base64 -D > ') and ' && stat -f %z ' in command
        if sys.platform == 'linux':
            # Execute the Mac command's decode/byte-count semantics using this fixture host's coreutils.
            command = command.replace('base64 -D > ', 'base64 --decode > ', 1).replace(' && stat -f %z ', ' && stat -c %s ', 1)
        result = subprocess.run(['/bin/bash', '-c', command], input=stdin_data,
                                text=True, capture_output=True, timeout=timeout)
        return {'returncode': result.returncode, 'output': result.stdout + result.stderr}
    env = SimpleNamespace(execute=execute)
    @contextmanager
    def environment(context, device_id):
        yield env
    monkeypatch.setattr(worker, 'environment', environment)
    def stage(path, content):
        Path(path).write_text(content)
        return SimpleNamespace(error=None)
    files = Mock()
    files.return_value.write_file.side_effect = stage
    monkeypatch.setattr(worker, 'ShellFileOperations', files)
    args = {'source': str(source), 'path': str(destination), 'context': {}}
    if interrupted:
        with pytest.raises(Exception, match='fixture lost RPC'):
            await worker.create_server().call_tool('put', args)
        assert destination.read_bytes() == b'previous'
    else:
        result = await worker.create_server().call_tool('put', args)
        assert json.loads(result.content[0].text)['bytes'] == len(data)
        assert destination.read_bytes() == data
    assert list(destination.parent.iterdir()) == [destination]
    files.assert_not_called()
