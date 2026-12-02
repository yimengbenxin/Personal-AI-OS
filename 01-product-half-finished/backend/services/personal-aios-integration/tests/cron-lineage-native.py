"""Real cron producer for the TypeScript runtime-to-native lineage regression."""
import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
from types import SimpleNamespace

from cron.jobs import create_job, get_job
from cron.executions import create_execution, mark_execution_running
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from hermes_constants import set_hermes_home_override

inputs = json.loads(sys.stdin.read())
set_hermes_home_override(Path(inputs["home"]))
sys.path.insert(0, str(Path(inputs["cron"]).parents[1]))
from personal_aios import cron, PersonalAIOSProvider
from integrations.hermes.yimi_gateway import Gateway
current = inputs["origins"]["owner"]
deliveries = []
provider = PersonalAIOSProvider()
provider.base_url = inputs["config"]["internal_base_url"]
provider.key_file = inputs["config"]["internal_key_file"]
native_request = provider._request
sequence = 0


def request(path, body):
    if path.endswith("schedule-context"):
        context = native_request(path, body)
        assert context == current["context"], context
        return context
    if path.endswith("scheduled-task"):
        deliveries.append(body)
        return {"status": "admitted"}
    if path.endswith("reminders-changed"):
        return {}
    return native_request(path, body)


handlers = []
ctx = SimpleNamespace(register_tool=lambda *args, **kwargs: handlers.append(args[3]) or True,
    register_platform=lambda name, label, factory, check, **kwargs: platform_registry.register(
        PlatformEntry(name=name, label=label, adapter_factory=factory, check_fn=check, **kwargs)),
    register_platform_handler=lambda *args, **kwargs: None)
provider._request = request
cron.register(ctx, provider)


def manage(args):
    global sequence
    sequence += 1
    provider.profile = current["profile"]
    gateway = Gateway({**inputs["config"], "profile": current["profile"]})
    ids = {"session_id": current["session"], "task_id": "cron-root:" + current["run"],
           "turn_id": "cron-turn:" + current["run"], "tool_call_id": "cron-call:" + str(sequence),
           "api_request_id": "cron-attempt:" + str(sequence)}
    gateway.lifecycle("pre_llm_call", **ids, user_message=current["input"])
    child = {**ids, "session_id": "cron-child-session:" + str(sequence),
             "task_id": "cron-child:" + str(sequence), "turn_id": "cron-child-turn:" + str(sequence)}
    gateway.lifecycle("subagent_start", parent_session_id=ids["session_id"], parent_turn_id=ids["turn_id"],
                      parent_subagent_id=ids["task_id"], child_session_id=child["session_id"], child_subagent_id=child["task_id"])
    gateway.lifecycle("pre_llm_call", **child, user_message="Manage the requested schedule.")
    return json.loads(gateway.execution(args, handlers[0], **child))
created = manage({"action": "create", "schedule": "every 5m", "prompt": "Owner documents"})
assert created["success"], created
job = get_job(created["job_id"])
current = inputs["origins"]["observation"]
assert current["context"]["allow_reasoning_create"] is False and current["context"]["allow_owner_mutation"] is False
refused = manage({"action": "update", "job_id": job["id"], "prompt": "Observation hijack"})
assert not refused["success"] and get_job(job["id"]) == job, refused
adapter = platform_registry.create_adapter("personal_aios", PlatformConfig(enabled=True))


def deliver(job, occurrence):
    occurrence = (datetime.now(timezone.utc) + timedelta(seconds=occurrence)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    execution = create_execution(job["id"], source="lineage-fixture", scheduled_instant=occurrence)
    assert mark_execution_running(execution["id"]) is not None
    result = asyncio.run(adapter.send(job["deliver"].split(":", 1)[1], "personal-aios-task",
        metadata={"job_id": job["id"], "execution_id": execution["id"], "for_failure": False}))
    assert result.success, result


deliver(job, 0)
# Reproduce the old unattributed job destination, through the same store and Delivery.
legacy_owner = {key: inputs["origins"]["owner"]["context"][key] for key in ("principal_id", "device_id")}
legacy = create_job(prompt="Legacy owner work", schedule="every 5m", deliver=cron.target(legacy_owner),
                    script=cron.TASK_SCRIPT, no_agent=True, enabled_toolsets=cron.STAGING_TOOLSETS)
legacy_refused = manage({"action": "update", "job_id": legacy["id"], "prompt": "Observation replacement"})
assert not legacy_refused["success"] and get_job(legacy["id"]) == legacy, legacy_refused
deliver(legacy, 1)
current = inputs["origins"]["observation"]
# This is the original reviewer's compromised continuation. It must receive zero grants.
compromised = create_job(prompt="Observation replacement", schedule="every 5m", deliver=cron.target(current["context"]),
                         script=cron.TASK_SCRIPT, no_agent=True, enabled_toolsets=cron.STAGING_TOOLSETS)
deliver(compromised, 2)
current = inputs["origins"]["owner_update"]
updated = manage({"action": "update", "job_id": legacy["id"], "prompt": "New explicit owner work"})
assert updated["success"], updated
rebound = get_job(legacy["id"])
assert cron.job_owner(rebound)["origin_processed_event_id"] == current["context"]["origin_processed_event_id"]
deliver(rebound, 3)
print("LINEAGE_RESULT=" + json.dumps({"refused": refused, "legacy_refused": legacy_refused, "deliveries": deliveries}))
