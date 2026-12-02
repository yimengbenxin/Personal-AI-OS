"""Native computer actions retain owner binding, source approval and per-device transport."""
from contextlib import contextmanager
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

ROOT = Path(__file__).parents[2]


@pytest.fixture
def computer(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import owner_mac_computer, owner_mac
    monkeypatch.setattr(owner_mac_computer, 'owner_mac', owner_mac, raising=False)
    return owner_mac_computer


def arguments(action='click'):
    return {'action': action, 'coordinate': [12, 34],
            'device_id': 'mac-a', 'context': {'run_id': 'actual-run', 'session_id': 'sid', 'tool_call_id': 'call'}}


def test_native_computer_registration_is_removed_leaving_only_execute(computer):
    assert callable(computer.execute)
    assert not hasattr(computer, 'register')
    assert not hasattr(computer, 'handle')


def test_remote_native_action_uses_actual_binding_and_original_session(computer, monkeypatch):
    from tools.computer_use import tool, cua_backend
    binding = {'device_id': 'actual-mac', 'home': '/Users/owner'}
    monkeypatch.setattr(computer.owner_mac, 'resolve', Mock(return_value=binding))
    env = Mock()
    env.execute.return_value = {'returncode': 0, 'output': '8.0'}
    @contextmanager
    def environment(context, device_id):
        assert context == arguments()['context'] and device_id == 'actual-mac'
        yield env
    monkeypatch.setattr(computer.owner_mac, 'environment', environment)
    native = Mock(return_value='{"ok":true}')
    monkeypatch.setattr(tool, 'handle_computer_use', native)
    backend = Mock()
    monkeypatch.setattr(cua_backend, 'CuaDriverBackend', backend)
    assert json.loads(computer.execute(arguments(), session_id='sid', tool_call_id='call')) == {'ok': True}
    forwarded = native.call_args.args[0]
    options = native.call_args.kwargs
    assert forwarded == {'action': 'click', 'coordinate': [12, 34], 'delivery_mode': 'background'}
    assert options['session_id'] == 'sid'
    assert options['backend_factory'].cache_key == ('actual-run', 'actual-mac')
    assert options['approval_gate']('click', {}) is None
    options['backend_factory']('standard')
    transport = backend.call_args.kwargs['driver_transport']
    assert 'PAIOS_OWNER_MAC_CUA_OBSERVE' not in transport['env']
    assert transport['args'][0].endswith('/owner_mac_cua.py')
    assert json.loads(transport['args'][1]) == arguments()['context'] and transport['args'][2] == 'actual-mac'


@pytest.mark.parametrize('idle', ['0.2', '1.99'])
def test_owner_input_blocks_before_native_dispatch(computer, monkeypatch, idle):
    from tools.computer_use import tool
    monkeypatch.setattr(computer.owner_mac, 'resolve', Mock(return_value={'device_id': 'mac-a'}))
    @contextmanager
    def environment(*args):
        yield SimpleNamespace(execute=lambda *a, **k: {'returncode': 0, 'output': idle})
    monkeypatch.setattr(computer.owner_mac, 'environment', environment)
    native = Mock()
    monkeypatch.setattr(tool, 'handle_computer_use', native)
    with pytest.raises(RuntimeError, match='Owner input active'):
        computer.execute(arguments(), session_id='sid')
    native.assert_not_called()


@pytest.mark.parametrize('entry', ['module', 'script'])
def test_ssh_wrapper_import_is_inert_and_quotes_driver_verbs(computer, monkeypatch, entry):
    import importlib.util
    import os
    import runpy
    import sys
    source = ROOT / 'integrations/hermes/personal_aios/owner_mac_cua.py'
    original_path = sys.path[:]
    spec = importlib.util.spec_from_file_location(computer.__package__ + '.owner_mac_cua', source)
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    assert sys.path == original_path
    def prepare_ssh(context, device, read_only=False):
        assert context == {'run_id': 'run'} and device == 'mac-a' and read_only is True
        return computer.owner_mac.SshTarget(
            binding={'device_id': 'mac-a'}, host='owner-mac-mac-a', user='wen', port=22001,
            cwd='/Users/wen', key_path='/run/owner-mac/mac-a/client_key',
            command=('ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-p', '22001', 'wen@127.0.0.1'))
    monkeypatch.setattr(computer.owner_mac, 'prepare_ssh', prepare_ssh)
    arguments = ['call', 'type_text', '{"text":"a;$(false) 中文"}']
    if entry == 'module':
        argv = wrapper.command({'run_id': 'run'}, 'mac-a', arguments)
    else:
        execute = Mock()
        monkeypatch.setattr(os, 'execvp', execute)
        monkeypatch.setattr(sys, 'path', sys.path[:])
        monkeypatch.setattr(sys, 'argv', [str(source), '{"run_id":"run"}', 'mac-a', *arguments])
        runpy.run_path(str(source), run_name='__main__')
        argv = execute.call_args.args[1]
        assert execute.call_args.args[0] == 'ssh'
    import shlex
    assert argv[:6] == ['ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
    assert argv[6:-1] == ['-p', '22001', 'wen@127.0.0.1']
    assert shlex.split(argv[-1])[-3:] == ['call', 'type_text', '{"text":"a;$(false) 中文"}']


def test_cua_wrapper_runs_one_ssh_invocation_without_prior_session_or_heavy_imports(tmp_path):
    import os
    import subprocess
    import sys
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    ssh_log = tmp_path / 'ssh-invocations.jsonl'
    fake_ssh = bin_dir / 'ssh'
    fake_ssh.write_text(
        f'#!{sys.executable}\n'
        'import json, os, sys\n'
        'with open(os.environ["FAKE_SSH_LOG"], "a") as fh:\n'
        '    fh.write(json.dumps(sys.argv) + "\\n")\n'
        'print(json.dumps({"mcp_invocation": ["mcp"]}))\n'
    )
    fake_ssh.chmod(0o755)
    driver = (
        'import json, os, sys\n'
        'from pathlib import Path\n'
        'from types import SimpleNamespace\n'
        'sys.path.insert(0, str(Path(sys.argv[1]) / "integrations/hermes/personal_aios"))\n'
        'import owner_mac, owner_mac_cua\n'
        'home = Path(sys.argv[2])\n'
        'owner_mac.pwd = SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(home)))\n'
        'calls = []\n'
        'def resolve(context, device_id, read_only=False):\n'
        '    calls.append((context, device_id, read_only))\n'
        '    return {"device_id": "mac-a", "ssh_user": "alice", "home": "/Users/alice", "visitor_port": 22001}\n'
        'owner_mac.resolve = resolve\n'
        'argv = owner_mac_cua.command({"run_id": "run"}, "mac-a", ["manifest"])\n'
        'heavy = [name for name in ("agent", "mcp", "mcp.server", "hermes_constants", "tools.environments.ssh", "tools.file_operations") if name in sys.modules]\n'
        'assert not heavy, f"heavy imports loaded: {heavy}"\n'
        'assert calls == [({"run_id": "run"}, "mac-a", True)], calls\n'
        'assert not Path(os.environ["FAKE_SSH_LOG"]).exists(), "command() must not invoke ssh"\n'
        'os.execvp(argv[0], argv)\n'
    )
    env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ.get("PATH", "")}',
           'FAKE_SSH_LOG': str(ssh_log), 'PAIOS_OWNER_MAC_ROOT': str(tmp_path / 'owner-mac'),
           'PAIOS_OWNER_MAC_CUA_OBSERVE': '0', 'PYTHONDONTWRITEBYTECODE': '1'}
    done = subprocess.run([sys.executable, '-c', driver, str(ROOT), str(tmp_path / 'home')],
                          env=env, capture_output=True, text=True, timeout=30)
    assert done.returncode == 0, done.stderr
    invocations = [json.loads(line) for line in ssh_log.read_text().splitlines()]
    assert len(invocations) == 1
    assert invocations[0][1:6] == ['-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
    assert 'alice@owner-mac-mac-a' in invocations[0]
    assert 'manifest' in invocations[0][-1]
    assert (tmp_path / 'home/.ssh/paios-owner-mac/mac-a.conf').exists()


def test_one_backend_session_across_read_and_input_keeps_target_and_refuses_readonly_click(computer, monkeypatch):
    from tools.bot_desktop import lease
    from tools.computer_use import cua_backend, tool
    created, resolved, idle_probes = [], [], []
    allow_mutation = True

    def resolve(context, device_id, read_only=False):
        resolved.append(read_only)
        if not read_only and not allow_mutation:
            raise computer.owner_mac.OwnerMacUnbound('OWNER_MAC_OWNER_REQUIRED')
        return {'device_id': 'actual-mac', 'home': '/Users/owner'}

    @contextmanager
    def environment(context, device_id):
        idle_probes.append(device_id)
        yield SimpleNamespace(execute=lambda *a, **k: {'returncode': 0, 'output': '5.0'})

    class StickyBackend(tool._NoopBackend):
        def __init__(self, permission_mode='standard', driver_transport=None):
            super().__init__()
            self.permission_mode = permission_mode
            self.driver_transport = driver_transport
            self.starts = 0
            self.stops = 0
            self._last_target = None
            created.append(self)

        def start(self):
            self.starts += 1

        def stop(self):
            self.stops += 1

        def capture(self, *pos, **kw):
            app = kw.get('app') or (pos[1] if len(pos) >= 2 else None)
            if app:
                self._last_target = app
            return super().capture(*pos, **{**kw, 'app': app or self._last_target})

    state = SimpleNamespace(epoch=1)
    monkeypatch.setattr(lease, 'assert_agent_may_act', lambda: state)
    monkeypatch.setattr(lease, 'get', lambda: state)
    monkeypatch.setattr(tool, '_cua_permission_mode', lambda sid: 'standard')
    monkeypatch.setattr(cua_backend, 'desktop_identity', lambda: 'test')
    monkeypatch.setattr(cua_backend, 'backend_display_stale', lambda old, new: False)
    monkeypatch.setattr(cua_backend, 'CuaDriverBackend', StickyBackend)
    monkeypatch.setattr(computer.owner_mac, 'resolve', resolve)
    monkeypatch.setattr(computer.owner_mac, 'environment', environment)

    sid = 'one-session-cua'
    try:
        first = json.loads(computer.execute({**arguments('capture'), 'app': 'Notes'}, session_id=sid, tool_call_id='c1'))
        computer.execute({**arguments('click'), 'capture_after': False}, session_id=sid, tool_call_id='c2')
        second = json.loads(computer.execute(arguments('capture'), session_id=sid, tool_call_id='c3'))
        computer.execute({**arguments('type'), 'text': 'hello', 'capture_after': False}, session_id=sid, tool_call_id='c4')

        assert len(created) == 1 and created[0].starts == 1 and created[0].stops == 0
        assert first.get('app') == 'Notes' and second.get('app') == 'Notes'
        assert created[0]._last_target == 'Notes'
        assert [name for name, _ in created[0].calls] == ['capture', 'click', 'capture', 'type']
        assert resolved == [True, False, True, False]
        assert idle_probes == ['actual-mac', 'actual-mac']

        allow_mutation = False
        calls_before = len(created[0].calls)
        probes_before = len(idle_probes)
        with pytest.raises(computer.owner_mac.OwnerMacUnbound) as refused:
            computer.execute(arguments('click'), session_id=sid, tool_call_id='c5')
        assert refused.value.code == 'OWNER_MAC_OWNER_REQUIRED'
        assert len(idle_probes) == probes_before
        assert len(created[0].calls) == calls_before
        assert len(created) == 1
    finally:
        tool.release_computer_use_session(sid)
