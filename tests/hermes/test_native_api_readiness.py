"""The standalone native API owns the readiness state of its adapter lifecycle."""
import asyncio
import importlib.util
import socket
from pathlib import Path
import signal
from uuid import uuid4

import pytest


@pytest.mark.asyncio
@pytest.mark.parametrize("connects,discovery_fails,multiplex", [(True, False, False), (False, False, False), (True, True, False), (True, False, True)])
async def test_native_api_readiness_follows_connected_lifecycle(tmp_path, monkeypatch, connects, discovery_fails, multiplex):
    from gateway import config, status, run
    # Restore this process-global owner after the real runner lifecycle completes.
    monkeypatch.setattr(run, '_gateway_runner_ref', run._gateway_runner_ref)
    from gateway.platforms import api_server
    from gateway.platforms.base import BasePlatformAdapter
    from gateway.readiness import collect_runtime_readiness
    from gateway import platform_registry as registry_module
    from gateway.platform_registry import PlatformRegistry, PlatformEntry
    from cron import scheduler_provider
    from agent.secret_scope import is_multiplex_active, set_multiplex_active
    from hermes_cli import plugins
    from hermes_cli import config as cli_config
    from plugins import memory
    import hermes_logging

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(cli_config, 'load_config', lambda: {'memory': {'provider': 'personal_aios/memory'}})
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
    monkeypatch.setattr(plugins.PluginManager, 'list_plugins', lambda self: [
        {'name': 'personal_aios', 'enabled': True, 'error': None}])
    monkeypatch.setattr(memory, 'load_memory_provider', lambda name: object())
    monkeypatch.setattr(hermes_logging, 'setup_logging', lambda **kwargs: None)
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('native_readiness_lifecycle', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    api_extra = {'host': '127.0.0.1'}
    if multiplex:
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            api_extra['port'] = reservation.getsockname()[1]
        api_extra['key'] = uuid4().hex
        (tmp_path / 'config.yaml').write_text('{}')
        profile_keys = {}
        for name in ('yimi-guest', 'yimi-care'):
            profile = tmp_path / 'profiles' / name
            profile.mkdir(parents=True)
            profile_keys[name] = uuid4().hex
            (profile / 'config.yaml').write_text('{}')
            (profile / '.env').write_text('API_SERVER_KEY=' + profile_keys[name] + '\n')
    api_config = config.PlatformConfig(enabled=True, extra=api_extra, gateway_restart_notification=False)
    monkeypatch.setattr(run, '_hermes_home', tmp_path)
    states = []

    async def discover(_config):
        if discovery_fails:
            raise RuntimeError("synthetic MCP discovery failure")

    class Adapter(BasePlatformAdapter):
        def __init__(self, adapter_config):
            super().__init__(adapter_config, config.Platform.API_SERVER)

        async def connect(self, *, is_reconnect=False):
            status.write_runtime_status(platform='api_server', platform_state='connected')
            states.append(('connecting', status.read_runtime_status()['gateway_state']))
            return connects

        async def get_chat_info(self, chat_id):
            return {'name': 'API Server', 'type': 'api'}

        async def disconnect(self):
            states.append(('disconnecting', status.read_runtime_status()['gateway_state']))

        async def send(self, chat_id, content, reply_to=None, metadata=None):
            raise AssertionError('Readiness fixture must not send messages')

    class Scheduler:
        def start(self, stop, **kwargs):
            stop.wait()

    from tools import mcp_tool_discovery
    monkeypatch.setattr(mcp_tool_discovery, 'get_mcp_status',
                        lambda: [{'status': 'failed'}] if discovery_fails else [])
    monkeypatch.setattr(run, '_discover_gateway_mcp_tools', discover)
    if not multiplex:
        monkeypatch.setattr(api_server, 'APIServerAdapter', Adapter)
    registry = PlatformRegistry()
    registry.register(PlatformEntry('personal_aios', 'Fixture delivery', Adapter, lambda: True))
    monkeypatch.setattr(registry_module, 'platform_registry', registry)
    gateway_config = config.GatewayConfig(platforms={config.Platform.API_SERVER: api_config,
        config.Platform('personal_aios'): api_config}, sessions_dir=tmp_path / 'sessions', multiplex_profiles=multiplex)
    monkeypatch.setattr(config, 'load_gateway_config', lambda: gateway_config)
    monkeypatch.setattr(scheduler_provider, 'InProcessCronScheduler', Scheduler)
    loop = asyncio.get_running_loop()

    observers = []
    def add_signal_handler(received_signal, callback, *args):
        if received_signal != signal.SIGINT:
            return
        async def observe_and_stop():
            try:
                for _ in range(6000):
                    runtime = status.read_runtime_status()
                    if runtime['gateway_state'] in {'running', 'degraded'}:
                        states.append(('ready', runtime['gateway_state']))
                        readiness = collect_runtime_readiness(configured_model='fixture', runtime_status=runtime)
                        states.append(('mcp', readiness['checks']['mcp']['status']))
                        if multiplex:
                            from aiohttp import ClientSession
                            async with ClientSession() as client:
                                base = f"http://127.0.0.1:{api_extra['port']}"
                                for name, key in profile_keys.items():
                                    async with client.get(f'{base}/p/{name}/v1/models', headers={'Authorization': 'Bearer ' + key}) as response:
                                        assert response.status == 200
                                    async with client.get(f'{base}/p/{name}/v1/models', headers={'Authorization': 'Bearer ' + api_extra['key']}) as response:
                                        assert response.status == 401
                        return
                    await asyncio.sleep(0.01)
                raise AssertionError('Native lifecycle did not settle before the fixture deadline')
            finally:
                callback(*args)
        observers.append(asyncio.create_task(observe_and_stop()))

    monkeypatch.setattr(loop, 'add_signal_handler', add_signal_handler)
    previous_multiplex = is_multiplex_active()
    try:
        await module._serve_native_api()
        await asyncio.gather(*observers)
    finally:
        set_multiplex_active(previous_multiplex)
    assert all(state == 'starting' for phase, state in states if phase == 'connecting')
    expected = 'running' if connects else 'degraded'
    assert any(phase == 'ready' for phase, _ in states)
    assert all(state == expected for phase, state in states if phase == 'ready')
    assert all(state == ('degraded' if discovery_fails else 'ok') for phase, state in states if phase == 'mcp')
    assert status.read_runtime_status()['gateway_state'] == 'stopped'


@pytest.mark.asyncio
async def test_native_launcher_surfaces_failed_process_verdict(tmp_path, monkeypatch):
    from gateway import config, run
    from gateway import platform_registry as registry_module
    from gateway.platform_registry import PlatformRegistry
    from hermes_cli import plugins
    from hermes_cli import config as cli_config
    from plugins import memory
    import hermes_logging

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(cli_config, 'load_config', lambda: {'memory': {'provider': 'personal_aios/memory'}})
    monkeypatch.setattr(registry_module, 'platform_registry', PlatformRegistry())
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
    monkeypatch.setattr(plugins.PluginManager, 'list_plugins', lambda self: [
        {'name': 'personal_aios', 'enabled': True, 'error': None}])
    monkeypatch.setattr(memory, 'load_memory_provider', lambda name: object())
    monkeypatch.setattr(hermes_logging, 'setup_logging', lambda **kwargs: None)
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('native_failed_process_verdict', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    gateway_config = config.GatewayConfig(platforms={config.Platform.API_SERVER:
        config.PlatformConfig(enabled=True, extra={'host': '127.0.0.1'})})
    monkeypatch.setattr(config, 'load_gateway_config', lambda: gateway_config)
    async def failed_process(selected):
        assert selected is gateway_config
        return False
    monkeypatch.setattr(run, 'start_gateway', failed_process)
    with pytest.raises(SystemExit) as failure:
        await module._serve_native_api()
    assert failure.value.code == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(('provider', 'reason'), [
    ('personal_aios', 'memory.provider: personal_aios/memory'),
    ('personal_aios/memory', 'general plugin did not load'),
])
async def test_native_launcher_rejects_incomplete_plugin_setup(tmp_path, monkeypatch, provider, reason):
    from hermes_cli import config as cli_config
    from hermes_cli import plugins
    import hermes_logging

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(hermes_logging, 'setup_logging', lambda **kwargs: None)
    monkeypatch.setattr(cli_config, 'load_config', lambda: {'memory': {'provider': provider}})
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
    monkeypatch.setattr(plugins.PluginManager, 'list_plugins', lambda self: [])
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('native_old_memory_binding', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with pytest.raises(RuntimeError, match=reason):
        await module._serve_native_api()
