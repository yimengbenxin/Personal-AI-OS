"""Bind the self MCP entry to native owner identity before MCP dispatch."""
import json


SELF_TOOLS = frozenset({"mcp__self__runtime_query", "mcp__self__runtime_status"})


def runtime_identity():
    from hermes_cli import __version__
    from hermes_cli.config import load_config_readonly
    from .workshop import builder_config
    model = load_config_readonly()["model"]
    remote_builder = bool(builder_config()["builder_url"])
    if isinstance(model, str):
        return {"hermes_version": __version__, "provider": None, "model": model,
                "remote_builder_configured": remote_builder}
    return {"hermes_version": __version__, "provider": model.get("provider"), "model": model.get("default"),
            "remote_builder_configured": remote_builder}


def recent_session_count(session_id):
    from tools.session_search_tool import session_search
    value = json.loads(session_search(query="", limit=10, current_session_id=session_id))
    count = value.get("count")
    if (value.get("success") is not True or value.get("mode") != "browse"
            or type(count) is not int or not 0 <= count <= 10):
        raise ValueError("SELF_SESSION_BROWSE_UNAVAILABLE")
    # Native browse returns a bounded page, excluding the active session. It has
    # no total or continuation contract, so it cannot prove a global L4 total.
    return {"sessions": count, "complete": False}


def register(ctx, provider):
    def bind_self(tool_name, args, session_id="", **kwargs):
        if tool_name not in SELF_TOOLS:
            return None
        try:
            from .call_context import tool_context
            context = tool_context(provider, {'session_id': session_id, **kwargs})['context']
            owner = provider._request("/internal/hermes/schedule-context", {"context": context})
            if owner.get("allow_owner_mutation") is not True:
                return {"action": "block", "message": "SELF_OWNER_REQUEST_REQUIRED"}
            # Override model-supplied transport claims. Never forward history content.
            trusted = {"_context": context, "_l4": None, "_identity": None, "_local": None}
            if tool_name == "mcp__self__runtime_query" and args.get("source", "metrics") in {"hermes_agent", "hermes_errors", "mcp_stderr", "errands", "release", "resources"}:
                from .self_observe import observe
                from .receipt_source import publish_receipt
                trusted["_local"] = observe(args, owner["principal_id"],
                    publish=lambda source, body: publish_receipt(provider, source, body, {"session_id": session_id, **kwargs}))
            if tool_name == "mcp__self__runtime_status":
                trusted["_l4"] = recent_session_count(session_id)
                trusted["_identity"] = runtime_identity()
            return {"action": "modify", "args": trusted}
        except Exception as error:
            # Hermes continues after escaped hook errors. This authorization hook
            # must return a blocking directive; expose type without sensitive text.
            return {"action": "block", "message": "SELF_CONTEXT_FAILED:" + type(error).__name__}
    ctx.register_hook("pre_tool_call", bind_self)

    def background_status(args, **kwargs):
        from uuid import uuid4
        from integrations.hermes.yimi_call_context import current_call
        from .call_context import tool_context
        from cron.jobs import list_jobs
        from .cron import job_owner
        # Each nested tool needs a distinct execution identity.
        call = current_call()
        context = tool_context(provider, {**call, 'tool_call_id': uuid4().hex})['context']
        owner = provider._request("/internal/hermes/schedule-context", {"context": context})
        if owner.get("allow_owner_mutation") is not True:
            raise ValueError("SELF_OWNER_REQUEST_REQUIRED")
        work = provider._request("/internal/hermes/tools/paios_task_amend",
                                 {"context": context, "args": {"action": "list"}})
        jobs = [{key: job.get(key) for key in ("id", "name", "state", "enabled", "next_run_at")}
                for job in list_jobs(include_disabled=True)
                if job.get("deliver", "").startswith("personal_aios:")
                and job_owner(job)["principal_id"] == owner["principal_id"]]
        if owner.get("platform_scheduled_tasks"):
            context = tool_context(provider, {**call, 'tool_call_id': uuid4().hex})['context']
            sched = provider._request("/internal/hermes/tools/paios_scheduled_task",
                                      {"context": context, "args": {"action": "list", "include_completed": True}})
            if not isinstance(sched.get("tasks"), list):
                raise ValueError("SCHEDULE_STATUS_UNAVAILABLE")
            jobs.extend({"source": "platform", "id": task["id"], "name": task["title"] or task["prompt"][:40],
                         "state": task["state"], "enabled": task["enabled"], "next_run_at": task["next_fire_at"]}
                        for task in sched["tasks"])
        return json.dumps({"active_runs": work["tasks"], "scheduled_jobs": jobs,
            "scope": "Current owner's admitted nonterminal runs across all continuities, excluding this query; platform schedules and native cron jobs. Delegated work remains part of its admitted run. Cron completed describes its trigger, not completion of an admitted run.",
            "complete": True}, ensure_ascii=False)

    schema = {"name": "paios_background_status",
              "description": "Read my current background work before answering whether tasks are running. Uses owner admissions across continuities and both platform schedules and native cron jobs. Read-only; failures mean unknown, never zero. A completed cron trigger does not complete an active admitted run.",
              "parameters": {"type": "object", "properties": {}, "additionalProperties": False}}
    if ctx.register_tool("paios_background_status", "memory", schema, background_status) is None:
        raise RuntimeError("Personal-AIOS background status tool was not registered")
