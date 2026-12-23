"""A real failed configured stdio MCP degrades the original API readiness owner."""
import asyncio
import importlib.util
import json
import os
import select
import signal
import socket
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.asyncio
@pytest.mark.parametrize('recovers', [False, True, pytest.param(
    'timeout', marks=pytest.mark.skipif(sys.platform != 'linux', reason='Linux namespace cleanup'))])
async def test_real_failed_mcp_does_not_publish_running(tmp_path, monkeypatch, recovers):
    # MCP cache is process-global; keep the real transport failure out of the suite process.
    if os.environ.get('PAIOS_MCP_READINESS_CHILD') != '1':
        environment = {**os.environ, 'PAIOS_MCP_READINESS_CHILD': '1'}
        command = [sys.executable, '-m', 'pytest',
                   str(Path(__file__).resolve()) + '::test_real_failed_mcp_does_not_publish_running[' + str(recovers) + ']',
                   '-q', '-s', '--tb=short']
        if sys.platform == 'linux':
            command = ['unshare', '--user', '--map-root-user', '--mount', '--pid', '--fork',
                       '--kill-child', '--mount-proc', *command]
        process = subprocess.Popen(command, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, start_new_session=True)
        try:
            if recovers == 'timeout':
                assert select.select([process.stdout], [], [], 60)[0]
                assert process.stdout.readline().strip() == 'namespace fixture ready'
            try:
                stdout, stderr = process.communicate(timeout=1 if recovers == 'timeout' else 90)
            except subprocess.TimeoutExpired:
                if recovers != 'timeout':
                    raise
            else:
                assert recovers != 'timeout'
                assert process.returncode == 0, stdout + stderr
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate(timeout=10)
        return
    if recovers == 'timeout':
        subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], start_new_session=True)
        print('namespace fixture ready', flush=True)
        await asyncio.sleep(120)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setenv('HERMES_SAFE_MODE', 'false')
    fixture = 'r2_actual_failed_stdio'
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    server_config = ({'url': f'http://127.0.0.1:{port}/mcp', 'timeout': 2, 'connect_timeout': 0.2, 'lazy': False}
                     if recovers else {'command': '/usr/bin/false', 'args': [], 'timeout': 2, 'lazy': False})
    server_config['tools'] = {'resources': False, 'prompts': False}
    (tmp_path / 'config.yaml').write_text(json.dumps({'memory': {'provider': 'personal_aios/memory'},
                                                     'model_catalog': {'enabled': False},
                                                     'mcp_servers': {fixture: server_config}}))
    from gateway import config, status, run
    # Restore this process-global owner after the real runner lifecycle completes.
    monkeypatch.setattr(run, '_gateway_runner_ref', run._gateway_runner_ref)
    from gateway.platforms.base import BasePlatformAdapter
    from gateway.readiness import collect_runtime_readiness
    from gateway.platforms import api_server
    from gateway import platform_registry as registry_module
    from gateway.platform_registry import PlatformRegistry, PlatformEntry
    from cron import scheduler_provider
    from hermes_cli import plugins
    from plugins import memory
    from tools import mcp_tool_discovery, mcp_tool_lifecycle
    import hermes_logging

    # Only peripheral API/provider/scheduler plumbing is replaced. Discovery, stdio
    # process, config load, MCP failure cache and runtime status are all original.
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
    monkeypatch.setattr(plugins.PluginManager, 'list_plugins', lambda self: [
        {'name': 'personal_aios', 'enabled': True, 'error': None}])
    monkeypatch.setattr(memory, 'load_memory_provider', lambda name: object())
    monkeypatch.setattr(hermes_logging, 'setup_logging', lambda **kwargs: None)
    repo = Path(__file__).parents[2]
    source = repo / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('r2_real_failure_runner', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    api_config = config.PlatformConfig(enabled=True, extra={'host': '127.0.0.1'}, gateway_restart_notification=False)
    facts = {}
    connected = asyncio.Event()

    class Adapter(BasePlatformAdapter):
        def __init__(self, adapter_config):
            super().__init__(adapter_config, config.Platform.API_SERVER)

        async def connect(self, *, is_reconnect=False):
            # Reaching connect proves the original discovery returned, not threw.
            facts['discovery_returned'] = True
            facts['mcp'] = [{key: row.get(key) for key in ('name', 'status', 'connected', 'tools')}
                            for row in mcp_tool_discovery.get_mcp_status()]
            status.write_runtime_status(platform='api_server', platform_state='connected')
            connected.set()
            return True

        async def get_chat_info(self, chat_id):
            return {'name': 'API Server', 'type': 'api'}

        async def disconnect(self):
            pass

        async def send(self, chat_id, content, reply_to=None, metadata=None):
            raise AssertionError('MCP readiness fixture must not send messages')

    class Scheduler:
        def start(self, stop, **kwargs):
            stop.wait()

    monkeypatch.setattr(api_server, 'APIServerAdapter', Adapter)
    registry = PlatformRegistry()
    registry.register(PlatformEntry('personal_aios', 'Fixture delivery', Adapter, lambda: True))
    monkeypatch.setattr(registry_module, 'platform_registry', registry)
    gateway_config = config.GatewayConfig(platforms={config.Platform.API_SERVER: api_config,
        config.Platform('personal_aios'): api_config}, sessions_dir=tmp_path / 'sessions', multiplex_profiles=False)
    monkeypatch.setattr(run, '_hermes_home', tmp_path)
    monkeypatch.setattr(config, 'load_gateway_config', lambda: gateway_config)
    monkeypatch.setattr(scheduler_provider, 'InProcessCronScheduler', Scheduler)
    loop = asyncio.get_running_loop()
    recovery = []
    servers = []

    def mcp_readiness():
        return collect_runtime_readiness(configured_model='fixture',
            runtime_status=status.read_runtime_status())['checks']['mcp']['status']

    def add_signal_handler(received_signal, callback, *args):
        if received_signal != signal.SIGINT:
            return
        if recovers:
            if recovery:
                return
            async def observe_recovery():
                await connected.wait()
                facts['initial_state'] = mcp_readiness()
                script = tmp_path / 'recovered_mcp.py'
                script.write_text('from mcp.server import MCPServer\n'
                                  'server=MCPServer("recovered")\n'
                                  '@server.tool()\ndef recovered_tool() -> str: return "recovered"\n'
                                  f'server.run(transport="streamable-http",host="127.0.0.1",port={port})\n')
                with (tmp_path / 'fixture-server.log').open('w') as log:
                    servers.append(subprocess.Popen([sys.executable, str(script)], stdout=log, stderr=subprocess.STDOUT))
                for _ in range(80):
                    if servers[0].poll() is not None:
                        facts['fixture_server_failure'] = (tmp_path / 'fixture-server.log').read_text()
                        break
                    if mcp_readiness() == 'ok':
                        rows = [{key: row.get(key) for key in ('name', 'status', 'connected', 'tools')}
                                for row in mcp_tool_discovery.get_mcp_status()]
                        if any(row['name'] == fixture and row['status'] == 'connected' and row['connected'] and row['tools'] == 1
                               for row in rows):
                            facts['recovered_mcp'] = rows
                            break
                    await asyncio.sleep(1)
                facts['ready_mcp_state'] = mcp_readiness()
                callback(*args)
            recovery.append(asyncio.create_task(observe_recovery()))
            return
        async def observe_failure():
            await connected.wait()
            facts['ready_mcp_state'] = mcp_readiness()
            callback(*args)
        recovery.append(asyncio.create_task(observe_failure()))

    monkeypatch.setattr(loop, 'add_signal_handler', add_signal_handler)
    try:
        await module._serve_native_api()
        await asyncio.gather(*recovery)
    finally:
        mcp_tool_lifecycle.shutdown_mcp_servers(names={fixture})
        for server in servers:
            server.terminate()
            server.wait(timeout=5)
    print('REAL_MCP_READINESS_FACTS=' + json.dumps(facts, sort_keys=True))
    failed = next((row for row in facts.get('mcp', []) if row['name'] == fixture), None)
    assert facts.get('discovery_returned') is True, 'Original startup discovery did not return'
    assert failed is not None and failed['status'] == 'failed', 'Precondition: actual stdio failure not cached'
    assert status.read_runtime_status()['gateway_state'] == 'stopped'
    if recovers:
        assert facts['initial_state'] == 'degraded', facts
        assert facts['ready_mcp_state'] == 'ok', facts
        recovered = next(row for row in facts['recovered_mcp'] if row['name'] == fixture)
        assert recovered['connected'] and recovered['status'] == 'connected' and recovered['tools'] == 1
    else:
        assert facts['ready_mcp_state'] == 'degraded', facts
