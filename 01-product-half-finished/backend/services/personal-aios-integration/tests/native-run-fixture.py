"""Real isolated native scope and approval fixture; no model or external effects."""
import aiohttp.web as web
import copy
import os
import json
import logging
import sys
from pathlib import Path
from types import SimpleNamespace
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from hermes_state import SessionDB
home = Path(sys.argv[1]).resolve()
home.mkdir(exist_ok=True)
token = set_hermes_home_override(home)
logging.disable(logging.CRITICAL)
db = SessionDB(home / "state.db")
agent = SimpleNamespace(session_id="fixture-session", _memory_manager=None, _session_db=db, _skip_mcp_refresh=False)
if "--approval-http" in sys.argv:
    # Only the model turn/tool effect is synthetic. Admission, HTTP, approval wait,
    # timeout and settlement remain native owners.
    import ast, asyncio, signal, uuid
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from tools.approval import request_tool_approval
    sys.path.insert(0, str(Path(__file__).resolve().parents[5]))
    from integrations.hermes.personal_aios import run_api
    source = Path(run_api.__file__)
    tree = ast.parse(source.read_text())
    server = next(node for node in ast.walk(tree) if isinstance(node, ast.ClassDef) and node.name == 'PersonalAIOSAPIServer')
    namespace = {**vars(run_api), 'APIServerAdapter': APIServerAdapter, 'web': web}
    exec(compile(ast.Module(body=[server], type_ignores=[]), str(source), 'exec'), namespace)
    settings = json.loads(Path(sys.argv[3]).read_text())
    if "approval_clock" in settings:
        # Only this probe's approval expiry/deadline clock is controlled; native waiting and settlement stay intact.
        from tools import approval_gateway_wait
        clock_file = Path(settings["approval_clock"])
        clock_origin = float(clock_file.read_text()) / 1000
        def approval_time():
            return float(clock_file.read_text()) / 1000
        def approval_monotonic():
            elapsed = approval_time() - clock_origin
            print(json.dumps({"approval_wait_observed": True}), flush=True)
            return elapsed
        approval_gateway_wait.time = SimpleNamespace(time=approval_time, monotonic=approval_monotonic)
    adapter = namespace['PersonalAIOSAPIServer'](PlatformConfig(enabled=True, extra={"key": settings["key"], "host": "127.0.0.1", "port": settings["port"]}))
    # The production runner has a session authority, but a hermes.run.v2 run is not admitted to it.
    adapter.gateway_runner = SimpleNamespace(session_authority=SimpleNamespace(db=db))
    async def no_live_bot_chat(*args):
        return None
    adapter._admit_to_live_bot_chat = no_live_bot_chat
    adapter._ensure_session_db = lambda: db
    def model_agent(**kwargs):
        current = SimpleNamespace(session_id=kwargs["session_id"], session_prompt_tokens=0,
                                  session_completion_tokens=0, session_total_tokens=0,
                                  tools=[], _memory_manager=None, _session_db=db, _interrupted=False, _skip_mcp_refresh=False)
        current._ensure_db_session = lambda: db.ensure_session(current.session_id, "api_server")
        current.interrupt = lambda *a, **k: setattr(current, "_interrupted", True)
        def turn(user_message, task_id, **kw):
            action = json.loads(user_message)
            if "content" in action:
                content = action["content"]
                action = (json.loads(content["app_event"]["prompt"])
                          if content.get("app_event", {}).get("kind") == "scheduled_task"
                          else json.loads(content["text"]))
            result = request_tool_approval('simulated_product_action', action['question'],
                                           rule_key=f'fixture:{uuid.uuid4().hex}')
            # The approved effect is only a returned fixture value, never an external action.
            result = {'approved': result['approved'], 'simulated_effect': result['approved']}
            return {"final_response": json.dumps(result)}
        current.run_conversation = turn
        return current
    adapter._create_agent = model_agent
    async def serve_approval():
        assert await adapter.connect(), "native approval fixture failed to bind"
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGTERM, stop.set)
        print(json.dumps({"ready": True}), flush=True)
        try:
            await stop.wait()
        finally:
            await adapter.disconnect()
    try:
        asyncio.run(serve_approval())
    finally:
        db.close(); reset_hermes_home_override(token)
    sys.exit(0)

if "--care-http" in sys.argv:
    import asyncio
    from unittest.mock import patch
    from aiohttp.test_utils import TestClient, TestServer
    from agent.memory_manager import MemoryManager
    from gateway.config import PlatformConfig
    from gateway.platforms import api_server, api_server_runs
    request = json.loads(Path(sys.argv[3]).read_text())
    owner_home = Path(request["owner_profile_home"]).resolve()
    if home != owner_home / "profiles" / "yimi-care":
        raise ValueError("Care probe home must be the admitted yimi-care profile under the supplied owner home")
    owner_db = SessionDB(owner_home / "state.db")
    hermes_root = Path(request["repo_root"]).resolve() / "integrations/hermes"
    sys.path.insert(0, str(hermes_root))
    from integrations.hermes import yimi_gateway
    import personal_aios
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    from personal_aios import PersonalAIOSProvider
    from personal_aios.call_context import tool_context
    class PublicContext:
        def __init__(self, values):
            self.values, self.hooks, self.middlewares = values, {}, {}
        def get_config(self, key, default=None):
            return self.values.get(key, default)
        def register_hook(self, name, callback):
            self.hooks[name] = callback
        def register_middleware(self, name, callback):
            self.middlewares[name] = callback
    gateway_config = {"internal_base_url": request["url"], "internal_key_file": request["key_file"],
                      "profile": request["profile"]}
    (home / "config.yaml").write_text(json.dumps({"personal_aios": gateway_config,
        "plugins": {"entries": {"personal_aios": {"allow_tool_override": True}}},
        "tools": {"tool_search": {"enabled": "off"}}}))
    public = PublicContext(gateway_config)
    yimi_gateway.register(public)
    plugin_manager = PluginManager(); plugin_manager._discovered = True
    plugins._plugin_manager = plugin_manager
    plugins._plugin_managers_by_home = {home.resolve(): plugin_manager}
    provider_instances = []
    original_request = PersonalAIOSProvider._request
    original_schemas = PersonalAIOSProvider.get_tool_schemas
    def fixture_request(self, path, body=None, max_bytes=1048576):
        if path == "/internal/hermes/tool-contracts":
            return copy.deepcopy(request["tool_contracts"])
        return original_request(self, path, body, max_bytes)
    def capture_provider(self):
        provider_instances.append(self)
        return original_schemas(self)
    with patch.object(PersonalAIOSProvider, "_request", fixture_request), \
            patch.object(PersonalAIOSProvider, "get_tool_schemas", capture_provider):
        personal_aios.register(PluginContext(PluginManifest(name="personal_aios", source="user"), plugin_manager))
    assert len(provider_instances) == 1
    provider = provider_instances[0]
    manager = MemoryManager(); manager.add_provider(provider)
    adapter = api_server.APIServerAdapter(PlatformConfig(enabled=True, extra={"key": "care-fixture-key"}))
    adapter._ensure_session_db = lambda: db
    agent._memory_manager = manager
    restricted = ["paios_ambient_journal_search", "paios_l5_read", "paios_l5_locate", "paios_l3_query",
                  "paios_l3_inspect", "paios_visual_recall", "paios_people"]
    safe_memory = home / "memories" / "MEMORY.md"
    safe_memory.parent.mkdir(parents=True, exist_ok=True)
    safe_memory.write_text("synthetic care memory sentinel\n")
    memory_before = safe_memory.read_text()
    results, decisions, proof = {}, {}, {}
    ids = {key: request[key] for key in ("session_id", "task_id", "turn_id", "api_request_id")}
    def fields(tool_name):
        return {**ids, "tool_call_id": f"care-{tool_name.replace('_', '-')}", "middleware_trace": []}
    def decide(tool_name, args):
        decision = public.hooks["pre_tool_call"](tool_name, args, **fields(tool_name))
        decisions[tool_name] = decision.get("action", "allow") if isinstance(decision, dict) else "allow"
        return decision
    def invoke(tool_name, args):
        call = fields(tool_name)
        def next_call(final_args):
            return provider.handle_tool_call(tool_name, final_args)
        return json.loads(public.middlewares["tool_execution"](args, next_call, **call))
    def turn(**kwargs):
        public.hooks["pre_llm_call"](user_message=request["input"], **fields("pre-llm"))
        binding = tool_context(provider, call=fields("tool-context"))
        from model_tools import get_tool_definitions
        from tools.registry import registry
        enabled_toolsets = ["personal_aios", "session_search", "memory"]
        schemas = get_tool_definitions(enabled_toolsets=enabled_toolsets, quiet_mode=True)
        requested_names = [row.get("function", {}).get("name", row.get("name")) for row in schemas]
        model = public.middlewares["llm_request"]({"tools": schemas}, **fields("model-catalog"), api_mode="chat_completions")
        model_names = [row.get("function", {}).get("name", row.get("name")) for row in model["request"]["tools"]]
        proof.update(binding=binding, model_tools=model_names)
        assert binding["scope"] == "care" and binding["grant_toolsets"] == [] and binding["is_child"] is False
        assert binding["context"]["run_id"] == request["run_id"]
        assert "paios_health_query" in model_names and "paios_open_reply" in model_names, (
            "public care catalog must retain source tools; "
            f"enabled_toolsets={enabled_toolsets}; "
            f"registered_names={sorted(registry.get_tool_names_for_toolset('personal_aios'))}; "
            f"requested_names={sorted(set(requested_names))}; model_names={sorted(set(model_names))}")
        assert not set(restricted).intersection(model_names)
        for name in ["session_search", *restricted, "memory"]:
            decision = decide(name, {"action": "add", "content": "synthetic care probe"} if name == "memory" else {})
            if name in {"session_search", *restricted, "memory"}:
                assert decisions[name] == "block", name
        for name in restricted:
            # The public native dispatcher blocks the call, and the source HTTP owner also refuses a direct bypass.
            results[name] = invoke(name, {})
            assert results[name].get("error_code") == "RUN_SCOPE_TOOL_DENIED", (name, results[name])
        for name, args in [("paios_health_query", {"metric": "overview"}),
                           ("paios_open_reply", {"reply_mode": "text"})]:
            decision = decide(name, args)
            assert decision is None or isinstance(decision, dict) and decision.get("action") == "modify", (name, decision)
            if decision is None:
                forwarded = args
            else:
                forwarded = decision.get("args")
                assert isinstance(forwarded, dict), (name, decision)
                expected_context = {"run_id": binding["context"]["run_id"],
                    "session_id": binding["context"]["session_id"], "tool_call_id": fields(name)["tool_call_id"]}
                assert forwarded == {**args, "_context": expected_context}, (name, forwarded)
            results[name] = invoke(name, forwarded)
        return {"final_response": "isolated native care dispatcher fixture"}
    agent.run_conversation = turn
    agent._ensure_db_session = lambda: db.ensure_session(agent.session_id, "api_server")
    agent.session_prompt_tokens = agent.session_completion_tokens = agent.session_total_tokens = 0
    launched = []
    async def capture(adapter, run, **kwargs):
        launched.append(run)
    async def admit():
        app = web.Application(); app.router.add_post("/v1/runs", adapter._handle_runs)
        with patch.object(api_server_runs, "_execute_run", capture), \
             patch.object(api_server_runs.uuid, "uuid4", return_value=SimpleNamespace(hex=request["run_id"].removeprefix("run_"))):
            async with TestClient(TestServer(app)) as client:
                response = await client.post("/v1/runs", headers={"Authorization": "Bearer care-fixture-key", "X-Hermes-Run-Contract": "hermes.run.v2"}, json={
                    "input": request["input"], "session_id": request["session_id"]})
                assert response.status == 202, await response.text()
                accepted = await response.json()
                await asyncio.gather(*adapter._active_run_tasks.values())
                agent.session_id = accepted["session_id"]
                agent.tools = manager.get_all_tool_schemas()
                agent._native_run_loop = asyncio.get_running_loop()
                await asyncio.to_thread(api_server_runs._run_agent_sync, adapter, launched[0], agent,
                                        lambda event: None, _api_server=api_server)
                return accepted
    try:
        print("PAIOS_CARE_HTTP_PROBE_READY", file=sys.stderr, flush=True)
        accepted = asyncio.run(admit())
        print(json.dumps({"results": results, "isolation": {
            "session_id": agent.session_id, "conversation_session_id": accepted["conversation_session_id"],
            "hidden": db.get_session(agent.session_id)["hidden"],
            "listed_sessions": [row["id"] for row in db.list_sessions_rich()],
            "owner_listed_sessions": [row["id"] for row in owner_db.list_sessions_rich()],
            "memory_unchanged": safe_memory.read_text() == memory_before,
            "native_session_id": request["session_id"], "reserved_input_matched": True},
            "binding": proof["binding"], "model_tools": proof["model_tools"], "decisions": decisions}))
    finally:
        plugin_manager.unload(); manager.shutdown_all(); owner_db.close(); db.close(); reset_hermes_home_override(token)
    sys.exit(0)
