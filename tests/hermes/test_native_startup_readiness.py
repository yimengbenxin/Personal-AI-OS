"""Public Hermes compatibility checks for native startup/reconnect status ownership."""
import time

import pytest

from gateway.config import Platform, PlatformConfig
from gateway.drain_control import clear_drain_request, write_drain_request
from gateway.status import flush_runtime_status_async, read_runtime_status
from tests.gateway.test_startup_failed_platform_reports_degraded import _HealthyAdapter, _runner


@pytest.fixture(autouse=True)
def preserve_native_runner_reference():
    """The fixture owns its constructor's weak reference, not other gateway lifetimes."""
    import gateway.run as native_run

    previous = native_run._gateway_runner_ref
    try:
        yield
    finally:
        native_run._gateway_runner_ref = previous


class _TransientAdapter(_HealthyAdapter):
    def __init__(self):
        super().__init__()
        self.available = False

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        return self.available


@pytest.mark.asyncio
@pytest.mark.parametrize("healthy_peer", [False, True])
async def test_transient_zero_connection_state_heals_through_reconnect(monkeypatch, tmp_path, healthy_peer):
    transient = _TransientAdapter()
    platforms = {Platform.TELEGRAM: PlatformConfig(enabled=True, token="***")}
    if healthy_peer:
        platforms[Platform.DISCORD] = PlatformConfig(enabled=True, token="***")
    peer = _HealthyAdapter()
    peer.platform = Platform.DISCORD
    runner = _runner(monkeypatch, tmp_path, platforms,
        lambda platform, config: transient if platform is Platform.TELEGRAM else peer)
    try:
        assert await runner.start() is True
        assert await flush_runtime_status_async()
        state = read_runtime_status()
        assert state["gateway_state"] == ("running" if healthy_peer else "degraded")
        assert state["platforms"]["telegram"]["state"] == "retrying"
        transient.available = True
        await runner._reconnect_failed_platform(Platform.TELEGRAM, time.monotonic() + 3600)
        assert await flush_runtime_status_async()
        state = read_runtime_status()
        assert state["gateway_state"] == "running"
        assert state["platforms"]["telegram"]["state"] == "connected"
        assert runner._failed_platforms == {}
    finally:
        await runner.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("lifecycle", ["_external_drain_active", "_draining", "stopped"])
async def test_reconnect_does_not_overwrite_lifecycle_status(monkeypatch, tmp_path, lifecycle):
    transient = _TransientAdapter()
    runner = _runner(monkeypatch, tmp_path,
        {Platform.TELEGRAM: PlatformConfig(enabled=True, token="***")},
        lambda platform, config: transient)
    try:
        if lifecycle == "_external_drain_active":
            write_drain_request(home=tmp_path)
        assert await runner.start() is True
        transient.available = True
        if lifecycle == "_external_drain_active":
            runner._enter_external_drain()
        else:
            runner._update_runtime_status("draining")
        with monkeypatch.context() as lifecycle_patch:
            if lifecycle != "_external_drain_active":
                lifecycle_patch.setattr(runner, "_running" if lifecycle == "stopped" else lifecycle,
                                       False if lifecycle == "stopped" else True)
            await runner._reconnect_failed_platform(Platform.TELEGRAM, time.monotonic() + 3600)
            assert await flush_runtime_status_async()
            state = read_runtime_status()
            assert state["platforms"]["telegram"]["state"] == "connected"
            assert state["gateway_state"] == "draining"
    finally:
        await runner.stop()
        if lifecycle == "_external_drain_active":
            clear_drain_request(home=tmp_path)
