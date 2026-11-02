"""Run only in Luna Max's isolated applied-proposal tree; no external services.

Runtime fault injection replaces run_job only. Claims, ledger, incidents, policy,
queue, live adapter transport and product admission conversion remain real.
"""
import asyncio
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from integrations.hermes.personal_aios import cron


@contextmanager
def delivery_home(monkeypatch, home, *, opt_in, label="owner"):
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    monkeypatch.delenv("PAIOS_STAGE", raising=False)
    home.mkdir(parents=True, exist_ok=True)
    token = set_hermes_home_override(home)
    calls = []
    owner = {"principal_id": label, "device_id": label + "-phone"}
    def request(path, body):
        calls.append((path, body))
        return {"status": "admitted" if path.endswith("scheduled-task") else "delivered"}
    ctx = SimpleNamespace(register_tool=lambda *a, **kw: True,
        register_platform=lambda name, label, factory, check, **kw: platform_registry.register(
            PlatformEntry(name=name, label=label, adapter_factory=factory, check_fn=check, **kw)),
        register_platform_handler=lambda *a, **kw: None)
    try:
        cron.register(ctx, SimpleNamespace(_request=request))
        policy = ", failure_delivery: {personal_aios: raw_always}" if opt_in else ""
        (home / "config.yaml").write_text(
            "cron: {wrap_response: false" + policy + "}\n"
            "platforms: {personal_aios: {enabled: true}}\n"
            "display: {suppress_warning_notifications: true, platforms: "
            "{personal_aios: {suppress_warning_notifications: false}}}\n")
        adapter = platform_registry.create_adapter("personal_aios", PlatformConfig(enabled=True))
        yield owner, adapter, calls
    finally:
        platform_registry.unregister("personal_aios")
        reset_hermes_home_override(token)


def claimed_attempt(owner, *, queued=False):
    from cron.jobs import claim_job_for_fire, create_job
    from cron.executions import create_execution

    job = create_job(prompt="fixture saved task", name="fixture schedule", schedule="every 2h",
        deliver=cron.target(owner), no_agent=not queued,
        **({} if queued else {"script": cron.TASK_SCRIPT}))
    claimed = claim_job_for_fire(job["id"], manual=True, return_job=True)
    assert claimed is not None
    execution = create_execution(job["id"], source="contract-fixture")
    claimed["execution_id"] = execution["id"]
    return job, claimed, execution


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["closed_incident", "blocked_config_silent", "model_unreachable"])
@pytest.mark.parametrize("opt_in", [False, True])
@pytest.mark.parametrize("queued", [False, True])
async def test_failure_admission_preserves_native_state(monkeypatch, tmp_path, fault, opt_in, queued):
    from cron import incidents, scheduler
    from cron.executions import get_execution
    from cron.jobs import get_job
    from cron.unreachable_retry import will_retry
    from gateway.config import Platform

    errors = {"closed_incident": "fixture stable failure",
              "blocked_config_silent": scheduler.BLOCKED_CONFIG_SILENT_MARKER + " fixture missing configured route",
              "model_unreachable": "fixture model connection unavailable"}
    error = errors[fault]
    def failed_run(job, **kwargs):
        if fault == "model_unreachable":
            job["_model_unreachable"] = True
            assert will_retry(job), "fixture must exercise the real retry-hold gate"
        return False, "fixture failed output", "", error
    monkeypatch.setattr(scheduler, "run_job", failed_run)
    with delivery_home(monkeypatch, tmp_path, opt_in=opt_in) as (owner, adapter, calls):
        job, claimed, execution = claimed_attempt(owner, queued=queued)
        incident_id = None
        if fault == "closed_incident":
            incident_id, _ = incidents.upsert_incident(job["id"], error)
            assert incidents.ack_incident(incident_id)
        loop = asyncio.get_running_loop()
        adapters = {Platform("personal_aios"): adapter}
        assert await asyncio.to_thread(scheduler.run_one_job, claimed, adapters=adapters, loop=loop)
        if queued:
            assert calls == [], "worker must persist its send rather than call the live adapter"
            await asyncio.to_thread(scheduler.drain_delivery_queue, adapters, loop)
        assert len(calls) == int(opt_in)
        if opt_in:
            path, body = calls[0]
            assert path == "/internal/hermes/scheduled-task"
            assert body["occurrence_id"] == "failure:" + execution["id"]
            assert body["failure"]["answer"] == error
            assert body["failure"]["terminal_reason"] == "failed"
            assert body["principal_id"] == owner["principal_id"]
        row = get_execution(execution["id"])
        assert row["status"] == "failed", "admission never changes native run success"
        saved = get_job(job["id"])
        assert saved["last_status"] == ("blocked_config" if fault == "blocked_config_silent" else "error")
        if incident_id:
            assert incidents.get_incident(incident_id)["state"] == "closed"
        if fault == "model_unreachable":
            assert saved["unreachable_retry"]["attempt"] == 1


@pytest.mark.asyncio
async def test_queued_identity_is_exact_attempt_in_own_profile(monkeypatch, tmp_path):
    from cron import scheduler
    from cron.executions import create_execution, mark_execution_running
    from cron.execution_identity import current_cron_execution
    from gateway.config import Platform

    monkeypatch.setattr(scheduler, "run_job", lambda *a, **kw: (True, "fixture result", "fixture result", None))
    seen = []
    for name in ("profile-a", "profile-b"):
        with delivery_home(monkeypatch, tmp_path / name, opt_in=True, label=name) as (owner, adapter, calls):
            job, claimed, execution = claimed_attempt(owner, queued=True)
            adapters = {Platform("personal_aios"): adapter}
            loop = asyncio.get_running_loop()
            assert await asyncio.to_thread(scheduler.run_one_job, claimed, adapters=adapters, loop=loop)
            assert calls == [] and current_cron_execution() is None
            # A newer row must never become the identity for the already queued payload.
            newer = create_execution(job["id"], source="later-unrelated-attempt")
            assert mark_execution_running(newer["id"]) is not None
            await asyncio.to_thread(scheduler.drain_delivery_queue, adapters, loop)
            assert len(calls) == 1
            path, body = calls[0]
            assert path == "/internal/hermes/scheduled-delivery"
            assert body["id"] == job["id"] + ":" + execution["id"]
            assert body["principal_id"] == name and body["device_id"] == name + "-phone"
            assert newer["id"] not in body["id"]
            assert body["text"] == "fixture result"
            seen.append(body["id"])
    assert len(set(seen)) == 2


@pytest.mark.asyncio
async def test_monitor_pending_identity_and_observation_survive_rejected_admission(monkeypatch, tmp_path):
    from cron import scheduler
    from cron.jobs import get_job, update_job
    from cron.monitor import check_monitor
    from gateway.config import Platform

    with delivery_home(monkeypatch, tmp_path, opt_in=True) as (owner, adapter, calls):
        job, claimed, execution = claimed_attempt(owner)
        (tmp_path / "scripts/source.py").write_text('print("fixture stable observation")\n')
        update_job(job["id"], {"monitor_script": "source.py"})
        claimed.update(monitor_script="source.py", _scheduled_instant="2026-10-30T00:00:00+00:00")
        observed = check_monitor(claimed)
        assert observed.ok and observed.changed
        pending = get_job(job["id"])["monitor_state"]["pending"]
        assert pending["context_block"] == observed.context_block
        # Reject once at the platform boundary. The native monitor owner must retain pending.
        real_send = adapter.send
        async def reject(*args, **kwargs):
            from gateway.platforms.base import SendResult
            return SendResult(success=False, error="fixture admission rejected")
        monkeypatch.setattr(adapter, "send", reject)
        monkeypatch.setattr(scheduler, "run_job", lambda *a, **kw: (True, "personal-aios-task", "personal-aios-task", None))
        loop = asyncio.get_running_loop()
        adapters = {Platform("personal_aios"): adapter}
        assert await asyncio.to_thread(scheduler.run_one_job, claimed, adapters=adapters, loop=loop)
        assert get_job(job["id"])["monitor_state"]["pending"] == pending
        monkeypatch.setattr(adapter, "send", real_send)
        # Native delivery of the persisted attempt, not a fabricated latest-execution lookup.
        assert await asyncio.to_thread(scheduler._deliver_result, claimed, "personal-aios-task", adapters=adapters, loop=loop) is None
        assert len(calls) == 1
        body = calls[0][1]
        assert "fixture stable observation" in body["prompt"]
        assert pending["context_block"] in body["prompt"]
        import hashlib
        assert body["occurrence_id"] == hashlib.sha256(pending["occurrence_id"].encode()).hexdigest()


@pytest.mark.asyncio
async def test_external_worker_script_failure_keeps_exact_queue_identity(monkeypatch, tmp_path):
    import json
    from threading import Event
    from cron import delivery_queue, scheduler
    from cron.executions import get_execution, mark_execution_handoff_pending
    from gateway.config import Platform

    # Isolate worker startup from installed plugins/secrets/hooks. The worker's native
    # adoption, run, enqueue-and-wait and the gateway's queue drain remain real.
    monkeypatch.setattr("hermes_cli.plugins.discover_plugins", lambda: None)
    monkeypatch.setattr("hermes_cli.env_loader.hydrate_profile_secret_sources", lambda home: None)
    monkeypatch.setattr("gateway.run_startup.GatewayStartupMixin._register_config_hooks", lambda *a, **kw: None)
    monkeypatch.setattr(delivery_queue, "DEFAULT_DELIVERY_WAIT_TIMEOUT_SECONDS", 10)
    ready = Event()
    enqueue = delivery_queue.enqueue
    def observe_enqueue(*args, **kwargs):
        result = enqueue(*args, **kwargs)
        ready.set()
        return result
    monkeypatch.setattr(delivery_queue, "enqueue", observe_enqueue)
    monkeypatch.setattr(scheduler, "run_job", lambda *a, **kw: (False, "fixture output", "", "fixture worker failure"))
    with delivery_home(monkeypatch, tmp_path, opt_in=True) as (owner, adapter, calls):
        job, claimed, execution = claimed_attempt(owner)
        assert mark_execution_handoff_pending(execution["id"]) is not None
        payload, ack = tmp_path / "worker.json", tmp_path / "worker.ready"
        payload.write_text(json.dumps({"job": claimed, "profile_home": str(tmp_path)}))
        worker = asyncio.create_task(asyncio.to_thread(scheduler._run_external_worker_payload, payload, ack))
        assert await asyncio.to_thread(ready.wait, 5), "real external-worker send must reach durable queue"
        assert calls == [] and ack.exists()
        assert json.loads(ack.read_text())["execution_id"] == execution["id"]
        assert await asyncio.to_thread(scheduler.drain_delivery_queue,
            {Platform("personal_aios"): adapter}, asyncio.get_running_loop()) == 1
        assert await asyncio.wait_for(worker, timeout=12)
        assert len(calls) == 1
        assert calls[0][0] == "/internal/hermes/scheduled-task"
        assert calls[0][1]["occurrence_id"] == "failure:" + execution["id"]
        assert calls[0][1]["failure"]["answer"] == "fixture worker failure"
        assert delivery_queue.get_status(execution["id"])["status"] == "delivered"
        assert get_execution(execution["id"])["status"] == "failed"
