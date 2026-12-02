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
                                                           home='/fixture/macos/alice', visitor_port=22001))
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


def test_environment_builds_identical_ssh_arguments_before_and_after_decoupling(monkeypatch, tmp_path):
    from tools.environments import ssh as native
    worker = load('owner_mac')
    binding = dict(device_id='mac_a', ssh_user='alice', home='/Users/alice', visitor_port=22001)
    monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
    monkeypatch.setattr(worker, 'resolve', lambda *args, **kwargs: dict(binding))
    monkeypatch.setenv('PAIOS_OWNER_MAC_ROOT', str(tmp_path))
    monkeypatch.setenv('PAIOS_OWNER_MAC_HOST', '127.0.0.1')
    monkeypatch.setattr(native.tempfile, 'gettempdir', lambda: str(tmp_path))
    monkeypatch.setattr(native.SSHEnvironment, 'init_session', lambda self: None)
    monkeypatch.setattr(native, 'run_capture', lambda command, timeout: SimpleNamespace(returncode=0, stdout='', stderr=''))

    baseline = native.SSHEnvironment(host='owner-mac-mac_a', user='alice', port=22001, cwd='/Users/alice',
        key_path=str(tmp_path / 'mac_a/client_key'), probe_only=True, sync_files=False, persistent=False)
    try:
        expected = baseline._build_ssh_command()
    finally:
        baseline.cleanup()

    with worker.environment({'run_id': 'run'}, 'mac_a') as env:
        actual = env._build_ssh_command()

    normalize = lambda argv: ['ControlPath=<socket>' if arg.startswith('ControlPath=') else arg for arg in argv]
    assert normalize(actual) == normalize(expected)
    target = worker.prepare_ssh({'run_id': 'run'}, 'mac_a', read_only=True)
    assert (target.host, target.user, target.port, target.cwd, target.key_path) == (
        'owner-mac-mac_a', 'alice', 22001, '/Users/alice', str(tmp_path / 'mac_a/client_key'))
    assert target.command == (
        'ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
        '-p', '22001', '-i', str(tmp_path / 'mac_a/client_key'), 'alice@owner-mac-mac_a')


def test_concurrent_mac_bindings_keep_each_pinned_ssh_configuration(monkeypatch, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    worker = load('owner_mac')
    monkeypatch.setattr(worker, 'pwd', SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(tmp_path / 'home'))))
    monkeypatch.setattr(worker, 'resolve', lambda _, device: dict(device_id=device, ssh_user='alice',
                                                                   home='/fixture/macos/alice', visitor_port=22001))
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
                                                               home='/fixture/macos/alice', visitor_port=port))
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


def load_package_server():
    package = ROOT / 'capability/packages/owner-mac'
    spec = importlib.util.spec_from_file_location('owner_mac_pkg_test', package / 'server/__init__.py',
        submodule_search_locations=[str(package / 'server')])
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = pkg
    spec.loader.exec_module(pkg)
    return importlib.import_module('owner_mac_pkg_test.package_server')


def test_connection_module_exposes_only_transport_interface_and_native_hook_is_removed():
    worker = load('owner_mac')
    for symbol in ('resolve', 'prepare_ssh', 'environment', 'SshTarget', 'OwnerMacUnbound'):
        assert hasattr(worker, symbol), symbol
    assert not hasattr(worker, 'create_server')
    assert not (ROOT / 'integrations/hermes/personal_aios/owner_mac_tools.py').exists()


@pytest.mark.asyncio
async def test_package_server_publishes_invocable_tools(monkeypatch, tmp_path):
    from contextlib import contextmanager
    from dataclasses import make_dataclass
    pkg = load_package_server()
    child_context = {'run_id': 'bound', 'child_id': 'delegated'}
    env = Mock()
    env.execute.return_value = {'output': '/Users/alice', 'returncode': 0}
    @contextmanager
    def environment(context, device_id, read_only=False):
        assert context == child_context and device_id == 'mac_a'
        yield env
    files = Mock()
    files.read_file.return_value = make_dataclass('ReadResult', ['content'])('fixture file')
    server = pkg.OwnerMacPackage(environment=environment, file_ops=lambda _: files)
    schemas = await server.list_tools()
    assert {t.name for t in schemas} == {'exec', 'read', 'write', 'fetch', 'put', 'computer_use'}
    result = await server.call_tool('exec', {'command': 'pwd', 'context': child_context, 'device_id': 'mac_a'})
    assert not result.is_error
    assert result.structured_content['status']['state'] == 'succeeded'
    assert result.structured_content['content'][0]['text'] == '/Users/alice'
    env.execute.assert_called_once_with('pwd', cwd='', timeout=60, bounded_capture=True)
    result = await server.call_tool('read', {'path': '/fixture/file.txt', 'context': child_context, 'device_id': 'mac_a'})
    assert not result.is_error
    assert result.structured_content['status']['state'] == 'succeeded'
    assert result.structured_content['content'][0]['text'] == 'fixture file'
    opened = tmp_path / 'browser-opened'
    command = 'IFS= read -r url; printf %s "$url" > ' + str(opened)
    link = 'https://example.invalid/control?authCode=synthetic'
    def execute(command, *, cwd, timeout, bounded_capture, stdin_data):
        completed = subprocess.run(['/bin/bash', '-c', command], input=stdin_data, text=True, capture_output=True)
        return {'output': completed.stdout + completed.stderr, 'returncode': completed.returncode}
    env.execute.side_effect = execute
    result = await server.call_tool('exec', {'command': command, 'stdin_data': link + '\n',
                                             'context': child_context, 'device_id': 'mac_a'})
    assert not result.is_error and link not in json.dumps(result.model_dump(by_alias=True))
    assert result.structured_content['status']['state'] == 'succeeded'
    assert opened.read_text() == link


@pytest.mark.asyncio
async def test_files_cross_without_entering_the_conversation(monkeypatch, tmp_path):
    import base64
    from contextlib import contextmanager
    pkg = load_package_server()
    png = bytes(range(256)) * 40
    env = Mock()
    env.execute.side_effect = [{'output': base64.b64encode(png).decode() + '\n', 'returncode': 0},
                               {'output': '', 'returncode': 1},
                               {'output': f'{len(png)}\n', 'returncode': 0}]
    @contextmanager
    def environment(context, device_id, read_only=False):
        yield env
    monkeypatch.setenv('PAIOS_OWNER_MAC_FILES', str(tmp_path / 'in'))
    files = Mock()
    files.return_value.write_file.return_value = SimpleNamespace(error=None)
    server = pkg.OwnerMacPackage(environment=environment, file_ops=files)
    got_receipt = (await server.call_tool('fetch', {'path': '/tmp/w x.png', 'context': {}})).structured_content
    got = {item['key']: item['value'] for item in got_receipt['values']}
    assert Path(got['path']).read_bytes() == png and got['bytes'] == len(png) and got['path'].endswith('-w x.png')
    assert "test -f '/tmp/w x.png'" in env.execute.call_args_list[0].args[0]
    missing = (await server.call_tool('fetch', {'path': '/tmp/missing.png', 'context': {}})).structured_content
    assert missing['status']['state'] == 'failed'
    source = tmp_path / 'r.xlsx'
    source.write_bytes(png)
    sent_receipt = (await server.call_tool('put', {'source': str(source), 'path': '/Users/a/r.xlsx', 'context': {}})).structured_content
    sent = {item['key']: item['value'] for item in sent_receipt['values']}
    assert sent == {'path': '/Users/a/r.xlsx', 'bytes': len(png)}
    assert base64.b64decode(env.execute.call_args.kwargs['stdin_data']) == png
    files.assert_not_called()


@pytest.mark.asyncio
async def test_put_rejects_oversized_source_before_allocating_contents(monkeypatch, tmp_path):
    pkg = load_package_server()
    monkeypatch.setattr(pkg, 'MAX_COPY', 1024)
    source = tmp_path / 'oversized'
    with source.open('wb') as stream:
        stream.truncate(4 * 1024 * 1024)
    server = pkg.OwnerMacPackage()
    tracemalloc.start()
    try:
        result = await server.call_tool('put', {'source': str(source), 'path': '/tmp/unused', 'context': {}})
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert result.structured_content['status'] == {'state': 'failed', 'reason_code': 'MAC_ARGUMENT_INVALID'}
    assert result.structured_content['next']['retry'] == 'forbidden'
    assert peak < 1024 * 1024, 'rejected source must not be allocated in full'


def test_put_rejects_fifo_without_waiting_for_a_writer(tmp_path):
    pkg = load_package_server()
    source = tmp_path / 'fifo'
    os.mkfifo(source)
    finished = threading.Event()
    results = []
    async def call():
        try:
            results.append(await pkg.OwnerMacPackage().call_tool('put', {
                'source': str(source), 'path': '/tmp/unused', 'context': {}}))
        finally:
            finished.set()
    thread = threading.Thread(target=lambda: asyncio.run(call()), daemon=True)
    thread.start()
    try:
        assert finished.wait(2), 'opening a FIFO must not wait for a writer'
        assert len(results) == 1
        assert results[0].structured_content['status'] == {'state': 'failed', 'reason_code': 'MAC_ARGUMENT_INVALID'}
        assert results[0].structured_content['next']['retry'] == 'forbidden'
    finally:
        if not finished.is_set():
            writer = os.open(source, os.O_WRONLY | os.O_NONBLOCK)
            os.close(writer)
        thread.join(timeout=2)


@pytest.mark.asyncio
@pytest.mark.parametrize('interrupted', [False, True])
async def test_put_streams_native_stdin_without_leaving_a_stage(monkeypatch, tmp_path, interrupted):
    from contextlib import contextmanager
    pkg = load_package_server()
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
    def environment(context, device_id, read_only=False):
        yield env
    def stage(path, content):
        Path(path).write_text(content)
        return SimpleNamespace(error=None)
    files = Mock()
    files.return_value.write_file.side_effect = stage
    server = pkg.OwnerMacPackage(environment=environment, file_ops=files)
    args = {'source': str(source), 'path': str(destination), 'context': {}}
    result = await server.call_tool('put', args)
    if interrupted:
        assert result.structured_content['status'] == {'state': 'unknown', 'reason_code': 'MAC_TRANSPORT_UNKNOWN'}
        assert result.structured_content['next']['retry'] == 'after_check'
        assert destination.read_bytes() == b'previous'
    else:
        assert result.structured_content['status']['state'] == 'succeeded'
        values = {item['key']: item['value'] for item in result.structured_content['values']}
        assert values['bytes'] == len(data)
        assert destination.read_bytes() == data
    assert list(destination.parent.iterdir()) == [destination]
    files.assert_not_called()
