"""The standalone native API owns the readiness state of its adapter lifecycle."""
import asyncio
import importlib.util
from pathlib import Path
import signal

import pytest


@pytest.mark.asyncio
@pytest.mark.parametrize("connects,discovery_fails", [(True, False), (False, False), (True, True)])
async def test_native_api_readiness_follows_connected_lifecycle(tmp_path, monkeypatch, connects, discovery_fails):
    from gateway import config, status, run
    # Restore this process-global owner after the real runner lifecycle completes.
    monkeypatch.setattr(run, '_gateway_runner_ref', run._gateway_runner_ref)
    from gateway.platforms import api_server
    from gateway.platforms.base import BasePlatformAdapter
    from gateway.readiness import collect_runtime_readiness
    from gateway import platform_registry as registry_module
    from gateway.platform_registry import PlatformRegistry, PlatformEntry
    from cron import scheduler_provider
    from hermes_cli import plugins
    from plugins import memory
    import hermes_logging

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
    monkeypatch.setattr(memory, 'load_memory_provider', lambda name: object())
    monkeypatch.setattr(hermes_logging, 'setup_logging', lambda **kwargs: None)
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('native_readiness_lifecycle', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    api_config = config.PlatformConfig(enabled=True, extra={'host': '127.0.0.1'}, gateway_restart_notification=False)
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
    monkeypatch.setattr(api_server, 'APIServerAdapter', Adapter)
    registry = PlatformRegistry()
    registry.register(PlatformEntry('personal_aios', 'Fixture delivery', Adapter, lambda: True))
    monkeypatch.setattr(registry_module, 'platform_registry', registry)
    gateway_config = config.GatewayConfig(platforms={config.Platform.API_SERVER: api_config,
        config.Platform('personal_aios'): api_config}, sessions_dir=tmp_path / 'sessions', multiplex_profiles=False)
    monkeypatch.setattr(config, 'load_gateway_config', lambda: gateway_config)
    monkeypatch.setattr(scheduler_provider, 'InProcessCronScheduler', Scheduler)
    loop = asyncio.get_running_loop()

    observers = []
    def add_signal_handler(received_signal, callback, *args):
        if received_signal != signal.SIGINT:
            return
        async def observe_and_stop():
            try:
                for _ in range(1000):
                    runtime = status.read_runtime_status()
                    if runtime['gateway_state'] in {'running', 'degraded'}:
                        states.append(('ready', runtime['gateway_state']))
                        readiness = collect_runtime_readiness(configured_model='fixture', runtime_status=runtime)
                        states.append(('mcp', readiness['checks']['mcp']['status']))
                        return
                    await asyncio.sleep(0.01)
                raise AssertionError('Native lifecycle did not settle before the fixture deadline')
            finally:
                callback(*args)
        observers.append(asyncio.create_task(observe_and_stop()))

    monkeypatch.setattr(loop, 'add_signal_handler', add_signal_handler)
    await module._serve_native_api()
    await asyncio.gather(*observers)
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
    from plugins import memory
    import hermes_logging

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(registry_module, 'platform_registry', PlatformRegistry())
    monkeypatch.setattr(plugins, 'discover_plugins', lambda: None)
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
