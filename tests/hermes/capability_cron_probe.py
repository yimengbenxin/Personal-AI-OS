"""A real native cron job, created by the product cron tool from a platform schedule context, then fired once.

Input (argv[1], JSON): home, root, context (the platform's schedule-context answer for the creating run), prompt.
Output: one line CRON_DELIVERY=<the body the personal_aios adapter posts to /internal/hermes/scheduled-task>.
"""
import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from types import SimpleNamespace

from cron.jobs import get_job
from cron.executions import create_execution, mark_execution_running
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from hermes_constants import set_hermes_home_override

inputs = json.loads(Path(sys.argv[1]).read_text())
set_hermes_home_override(Path(inputs["home"]))
sys.path.insert(0, str(Path(inputs["root"])))
sys.path.insert(0, str(Path(inputs["root"]) / "integrations/hermes"))
from personal_aios import cron, PersonalAIOSProvider  # noqa: E402
from integrations.hermes.yimi_gateway import Gateway  # noqa: E402

deliveries = []
gateway = Gateway(inputs['config'])
provider = PersonalAIOSProvider()
provider.base_url = inputs['config']['internal_base_url']
provider.key_file = inputs['config']['internal_key_file']
provider.profile = 'default'
native_request = provider._request
ids = {'session_id': inputs['session'], 'task_id': 'cron-create:' + inputs['run'],
       'turn_id': 'cron-create-turn:' + inputs['run'], 'tool_call_id': 'cron-create-call',
       'api_request_id': 'cron-create-attempt'}
gateway.lifecycle('pre_llm_call', **ids, user_message=inputs['input'])
child = {'session_id': 'cron-child-session:' + inputs['run'], 'task_id': 'cron-child:' + inputs['run'],
         'turn_id': 'cron-child-turn:' + inputs['run'], 'tool_call_id': 'cron-create-call',
         'api_request_id': 'cron-create-attempt'}
gateway.lifecycle('subagent_start', parent_session_id=ids['session_id'], parent_turn_id=ids['turn_id'],
                  parent_subagent_id=ids['task_id'], child_session_id=child['session_id'], child_subagent_id=child['task_id'])
gateway.lifecycle('pre_llm_call', **child, user_message='Create the owner-requested schedule.')


def request(path, body):
    if path.endswith("schedule-context"):
        context = native_request(path, body)
        assert context == inputs["context"], context
        return context
    if path.endswith("scheduled-task"):
        deliveries.append(body)
        return {"status": "admitted"}
    if path.endswith("reminders-changed"):
        return {}
    return native_request(path, body)


provider._request = request
handlers = []
ctx = SimpleNamespace(register_tool=lambda *args, **kwargs: handlers.append(args[3]) or True,
    register_platform=lambda name, label, factory, check, **kwargs: platform_registry.register(
        PlatformEntry(name=name, label=label, adapter_factory=factory, check_fn=check, **kwargs)),
    register_platform_handler=lambda *args, **kwargs: None)
cron.register(ctx, provider)
created = json.loads(gateway.execution(
    {"action": "create", "schedule": "every 1d", "prompt": inputs["prompt"]}, handlers[0], **child))
assert created["success"], created
job = get_job(created["job_id"])
adapter = platform_registry.create_adapter("personal_aios", PlatformConfig(enabled=True))
execution = create_execution(job["id"], source="integration-fixture", scheduled_instant=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
assert mark_execution_running(execution["id"]) is not None
result = asyncio.run(adapter.send(job["deliver"].split(":", 1)[1], "personal-aios-task",
    metadata={"job_id": job["id"], "execution_id": execution["id"], "for_failure": False}))
assert result.success and len(deliveries) == 1, (result, deliveries)
print("CRON_DELIVERY=" + json.dumps({**deliveries[0], "native_job": {"id": job["id"], "prompt": job["prompt"],
    "script": job.get("script"), "deliver": job["deliver"]}}, ensure_ascii=False))
