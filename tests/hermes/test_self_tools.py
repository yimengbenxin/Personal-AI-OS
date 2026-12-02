"""Owner identity and bounded native browse at the MCP trust boundary."""
import importlib
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

SOURCE = Path(__file__).parents[2] / "integrations/hermes/personal_aios/self_tools.py"
from integrations.hermes.personal_aios import self_tools

IDS = {"session_id": "native-session", "task_id": "native-task", "turn_id": "native-turn",
       "tool_call_id": "native-call", "api_request_id": "native-attempt"}


@pytest.fixture
def harness(monkeypatch):
    state = SimpleNamespace(run="native-run", allowed=True, calls=[], browse=[])
    monkeypatch.setattr(self_tools, "runtime_identity", lambda: {"hermes_version": "fixture", "provider": "configured", "model": "configured", "remote_builder_configured": False})
    monkeypatch.syspath_prepend(str(SOURCE.parents[2]))
    from integrations.hermes import yimi_call_context as yimi_gateway
    def current_call(fields=None, **_kwargs):
        if fields is None:
            return IDS
        if not all(fields.get(key) for key in IDS):
            raise RuntimeError("native_tool_context_required")
        return {key: fields[key] for key in IDS}
    monkeypatch.setattr(yimi_gateway, "current_call", current_call)
    def browse(**kwargs):
        state.browse.append(kwargs)
        return json.dumps({"success": True, "mode": "browse", "count": 4,
                           "results": [{"preview": "private transcript"}]})
    monkeypatch.setitem(sys.modules, "tools.session_search_tool", SimpleNamespace(session_search=browse))
    def request(path, body):
        state.calls.append((path, body))
        return {"principal_id": "owner", "allow_owner_mutation": state.allowed}
    def gateway_request(operation, body):
        state.calls.append((operation, body))
        assert operation == "tool-context"
        return {"context": {"run_id": state.run, "session_id": body["session_id"],
                             "tool_call_id": body["tool_call_id"]}, "scope": "owner",
                "grant_toolsets": [], "is_child": False}
    def register_hook(name, callback):
        assert name == "pre_tool_call"
        state.hook = callback
    provider = SimpleNamespace(_request=request, _gateway_request=gateway_request)
    self_tools.register(SimpleNamespace(register_hook=register_hook, register_tool=lambda *args: args[0]), provider)
    return state


def test_platform_refusal_prevents_owner_state_reads(harness):
    harness.allowed = False
    result = harness.hook("mcp__self__runtime_status", {}, **IDS)
    assert result == {"action": "block", "message": "SELF_OWNER_REQUEST_REQUIRED"}
    assert harness.calls[0] == ("tool-context", IDS)
    assert harness.calls[1] == ("/internal/hermes/schedule-context", {"context": {
        "run_id": "native-run", "session_id": IDS["session_id"], "tool_call_id": IDS["tool_call_id"]}})
    assert harness.browse == []


@pytest.mark.parametrize("missing", ["run", "session", "call"])
def test_unbound_runs_block(harness, missing):
    fields = dict(IDS)
    if missing == "run":
        harness.run = ""
        harness.allowed = False
    else:
        fields[{"session": "session_id", "call": "tool_call_id"}[missing]] = ""
    result = harness.hook("mcp__self__runtime_query", {}, **fields)
    assert result["action"] == "block"
    if missing == "run":
        assert harness.calls[0][0] == "tool-context"
        assert harness.calls[1][0] == "/internal/hermes/schedule-context"
    else:
        assert not harness.calls


def test_background_owner_cannot_use_self(harness):
    harness.allowed = False
    assert harness.hook("mcp__self__runtime_status", {}, **IDS)["action"] == "block"
    assert harness.browse == []


def test_overwrites_spoofed_claims_and_drops_history(harness):
    args = {"_context": {"run_id": "spoof"}, "_l4": {"sessions": 999, "complete": True}}
    result = harness.hook("mcp__self__runtime_status", args, **IDS)
    assert result == {"action": "modify", "args": {
        "_context": {"run_id": "native-run", "session_id": IDS["session_id"], "tool_call_id": IDS["tool_call_id"]},
        "_l4": {"sessions": 4, "complete": False},
        "_identity": {"hermes_version": "fixture", "provider": "configured", "model": "configured", "remote_builder_configured": False}, "_local": None}}
    assert harness.browse == [{"query": "", "limit": 10, "current_session_id": IDS["session_id"]}]
    assert "private transcript" not in json.dumps(result)


def test_query_clears_spoofed_l4_without_browsing(harness):
    result = harness.hook("mcp__self__runtime_query", {"_l4": {"sessions": 999}}, **IDS)
    assert result["args"]["_l4"] is None and harness.browse == []
    assert result["args"]["_identity"] is None


@pytest.mark.parametrize("model", ["configured-model", {"default": "configured-model", "provider": "configured-provider", "api_key": "never return"}])
def test_runtime_identity_reads_only_configured_model_names(monkeypatch, model):
    from hermes_cli import config
    monkeypatch.delenv("PAIOS_BUILDER_URL", raising=False)
    monkeypatch.setattr(config, "load_config_readonly", lambda: {"model": model, "api_key": "never return"})
    identity = self_tools.runtime_identity()
    assert identity["model"] == "configured-model"
    assert identity["remote_builder_configured"] is False
    assert set(identity) == {"hermes_version", "provider", "model", "remote_builder_configured"}
    assert "never return" not in json.dumps(identity)
    monkeypatch.setenv("PAIOS_BUILDER_URL", "https://builder.invalid:18664")
    configured = self_tools.runtime_identity()
    assert configured["remote_builder_configured"] is True
    assert "builder.invalid" not in json.dumps(configured)


def test_unrelated_tool_is_untouched(harness):
    assert harness.hook("mcp__other__runtime_status", {}) is None
    assert harness.calls == []


def test_browse_failure_blocks_instead_of_escaping(harness, monkeypatch):
    def unavailable(**kwargs):
        raise RuntimeError("secret detail")
    monkeypatch.setattr(sys.modules["tools.session_search_tool"], "session_search", unavailable)
    result = harness.hook("mcp__self__runtime_status", {}, **IDS)
    assert result == {"action": "block", "message": "SELF_CONTEXT_FAILED:RuntimeError"}


@pytest.mark.parametrize("count", [True, -1, 11, "4"])
def test_native_browse_contract_errors_block(harness, monkeypatch, count):
    monkeypatch.setattr(sys.modules["tools.session_search_tool"], "session_search",
                        lambda **kwargs: json.dumps({"success": True, "mode": "browse", "count": count}))
    assert harness.hook("mcp__self__runtime_status", {}, **IDS)["action"] == "block"


def test_native_dispatcher_merges_claims_and_stops_restricted_runs(harness, monkeypatch):
    monkeypatch.syspath_prepend(os.environ["PAIOS_NATIVE_SOURCE_TEST_ROOT"])
    from hermes_cli import plugins
    monkeypatch.setattr(plugins, "invoke_hook", lambda name, **kwargs: [harness.hook(**kwargs)])
    for question, tool in [("你能访问什么？", "runtime_query"), ("你记住多少会话？", "runtime_status")]:
        block, modified = plugins._dispatch_pre_tool_call_hooks(
            "mcp__self__" + tool, {"question": question, "_context": {"run_id": "spoof"}},
            **IDS)
        assert block is None and modified["question"] == question
        assert modified["_context"]["run_id"] == "native-run"
        harness.allowed = False
        block, _ = plugins._dispatch_pre_tool_call_hooks(
            "mcp__self__" + tool, {}, **IDS)
        assert block == "SELF_OWNER_REQUEST_REQUIRED"
        harness.allowed = True


def test_local_observation_uses_admitted_principal_and_replaces_model_data(harness, monkeypatch):
    module = importlib.import_module(self_tools.__package__ + '.self_observe')
    seen = []
    def observe(args, principal, publish=None):
        assert callable(publish)
        seen.append(principal)
        return {'source': 'hermes_agent', 'lines': ['redacted']}
    monkeypatch.setattr(module, 'observe', observe)
    result = harness.hook('mcp__self__runtime_query', {'source': 'hermes_agent', '_local': {'lines': ['spoof']}},
                          **{**IDS, 'session_id': 'delegated-child'})
    assert result['args']['_local']['lines'] == ['redacted']
    assert seen == ['owner']
    harness.allowed = False
    assert harness.hook('mcp__self__runtime_query', {'source': 'hermes_agent'},
                        **{**IDS, 'session_id': 'child'})['action'] == 'block'
    assert seen == ['owner']
