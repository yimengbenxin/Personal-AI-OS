"""Workshop package sandbox and loopback credential startup authority."""
import json
import hmac
import logging
import os
from pathlib import Path
import shlex
import subprocess
import uuid

class BuilderRefusal(ValueError):
    """A bounded public validation or native Hub refusal, without a traceback."""


def authorized(headers, token):
    return hmac.compare_digest(headers.get('Authorization', ''), 'Bearer ' + token)


def test_tool(files):
    from tools.terminal_tool import ensure_task_env, _evict_environment_for_task
    if (not isinstance(files, dict) or not files
            or any(not isinstance(k, str) or not isinstance(v, str) for k, v in files.items())
            or 'scripts/test.py' not in files):
        raise BuilderRefusal('Invalid test package')
    for name in files:
        path = Path(name)
        if path.is_absolute() or '..' in path.parts or not path.parts:
            raise BuilderRefusal('Invalid package path')
    script = ('import json,pathlib,tempfile,subprocess,sys,shutil\n'
              'root=pathlib.Path(tempfile.mkdtemp(prefix="tool-test-",dir="/workshop"))\n'
              'try:\n'
              ' for name,content in json.load(sys.stdin).items():\n'
              '  path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_text(content)\n'
              ' result=subprocess.run([sys.executable,"scripts/test.py"],cwd=root,timeout=40)\n'
              ' sys.exit(result.returncode)\n'
              'finally: shutil.rmtree(root)\n')
    task = 'verify-' + uuid.uuid4().hex
    try:
        environment = ensure_task_env(task)
        if environment is None:
            raise RuntimeError('Test sandbox is unavailable')
        result = environment.execute('python3 -c ' + shlex.quote(script),
            timeout=50, stdin_data=json.dumps(files), bounded_capture=True)
    finally:
        _evict_environment_for_task(task)
    return {'success': result.get('returncode') == 0 and not result.get('error'), 'result': result}


def _run_capability_sandbox(action: str, payload: dict, *, terminal: dict | None,
                            timeout: int, refusal: str) -> dict:
    from hermes_cli.config import load_config
    from . import workshop_ssh_argv
    if action not in ('capability-check', 'capability-invoke'):
        raise ValueError('Invalid capability sandbox action')
    if terminal is None:
        terminal = load_config()['terminal']
    argv = workshop_ssh_argv(terminal) + ['workshop-scope ' + action]
    try:
        result = subprocess.run(argv, input=json.dumps(payload).encode(), capture_output=True, timeout=timeout)
        code, output = result.returncode, result.stderr or result.stdout
        if not code:
            return json.loads(result.stdout)
    except subprocess.TimeoutExpired as error:
        code, output = 'timeout', error.stderr or error.stdout or b''
    except (json.JSONDecodeError, UnicodeDecodeError):
        code = '0 (invalid JSON)'
    # Only known diagnostics are safe to copy from untrusted output.
    diagnostics = ('Permission denied', 'Operation not permitted', 'Host key verification failed',
                   'Connection refused', 'sandbox_evidence_missing', 'package_path_invalid', 'mcp_tool_result_invalid')
    summary = ', '.join(message for message in diagnostics if message.encode() in output)
    logging.getLogger(__name__).warning('%s returncode=%s (%d bytes) %s', action, code, len(output), summary[:240])
    raise BuilderRefusal(refusal)


def check_capability(files: dict, *, terminal: dict | None = None) -> dict:
    import tempfile
    from hermes_cli.plugin_validate import validate_plugin_dir
    if not isinstance(files, dict) or not files or len(files) > 32:
        raise BuilderRefusal('Invalid capability package')
    for name, content in files.items():
        if (not isinstance(name, str) or not isinstance(content, str) or Path(name).is_absolute()
                or any(part in ('..', '.', '') for part in name.split('/'))
                or name in {'plugin.yaml', 'plugin.yml', '__init__.py', 'hooks.json'} or name.startswith('hooks/')):
            raise BuilderRefusal('Only portable package files are accepted')
    sizes = [len(content.encode()) for content in files.values()]
    if max(sizes) > 131072 or sum(sizes) > 524288:
        raise BuilderRefusal('Capability package budget exceeded')
    with tempfile.TemporaryDirectory(prefix='capability-manifest-') as directory:
        for name, content in files.items():
            path = Path(directory) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        if not validate_plugin_dir(Path(directory)).ok:
            raise BuilderRefusal('Hermes plugin validation failed')
    return _run_capability_sandbox('capability-check', files, terminal=terminal, timeout=300,
                                   refusal='Registration sandbox failed')


def invoke_capability(request: dict, *, terminal: dict | None = None) -> dict:
    if not isinstance(request, dict) or set(request) != {'files', 'call'}:
        raise BuilderRefusal('Invalid capability invocation')
    files = request['files']
    if not isinstance(files, dict) or not files or len(files) > 32 or sum(len(v.encode()) for v in files.values()) > 524288:
        raise BuilderRefusal('Capability package budget exceeded')
    if request['call'].get('method') not in ('tools/list', 'tools/call'):
        raise BuilderRefusal('Invalid capability method')
    return _run_capability_sandbox('capability-invoke', request, terminal=terminal, timeout=120,
                                   refusal='Capability execution sandbox failed')


def prepare_server():
    from agent.terminal_env_registry import register_provider
    from . import WorkshopEnvironmentProvider
    register_provider(WorkshopEnvironmentProvider())
    import importlib.util
    spec = importlib.util.spec_from_file_location('builder_config', '/opt/paios/workshop-builder-init.py')
    config = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(config)
    home = Path(os.environ['HERMES_HOME'])
    token_path = config.prepare_privileged(home)
    os.environ['HOME'] = str(home)
    if os.geteuid() == 0:
        os.setgid(10000)
        os.setuid(10000)
    if __package__:
        from . import initialize_credentials
    else:
        from model_transport import initialize_credentials
    return config.prepare_runtime(home, token_path, initialize_credentials)
