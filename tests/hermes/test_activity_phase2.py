"""Real local MCP progress and durable native run recovery; no model or device calls."""
import asyncio
import json
import sys
from types import SimpleNamespace

import pytest

SERVER = '''
import asyncio
from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

async def call(ctx, params):
    for n in (1, 2):
        await ctx.session.send_progress_notification(ctx.params["_meta"]["progressToken"], n, 2,
            message="private /tmp/secret https://private.invalid token=hidden")
        await asyncio.sleep(0.01)
    return types.CallToolResult(content=[types.TextContent(type="text", text=params.arguments["label"])])

async def list_tools(ctx, params):
    return types.ListToolsResult(tools=[types.Tool(name="progress", inputSchema={"type":"object"})])

async def main():
    server = Server("activity-progress-fixture", on_call_tool=call, on_list_tools=list_tools)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())
asyncio.run(main())
'''


@pytest.mark.asyncio
async def test_real_stdio_mcp_progress_retains_parallel_call_identity(tmp_path, monkeypatch, native_run):
    import threading
    from agent.tool_executor import _dispatch_authorized_once, _ManagedToolResult, _ToolCallRef
    from agent.tool_guardrails import ToolCallGuardrailController
    from tools import mcp_tool
    from tools.mcp_tool_discovery import register_mcp_servers
    from tools.mcp_tool_lifecycle import shutdown_mcp_servers
    from tools.registry import registry

    script = tmp_path / 'progress_server.py'
    script.write_text(SERVER)
    adapter = native_run()
    reserve(adapter)
    public = adapter._make_run_event_callback('run', asyncio.get_running_loop())
    emitted = []
    loop = asyncio.new_event_loop()
    ready = threading.Event()
    thread = threading.Thread(target=loop.run_forever, name='synthetic-mcp-loop')
    thread.start()
    loop.call_soon_threadsafe(ready.set)
    assert ready.wait(3)
    monkeypatch.setattr(mcp_tool, '_mcp_loop', loop)
    monkeypatch.setattr(mcp_tool, '_mcp_thread', thread)
    server_name = 'activity_progress_fixture'

    def invoke(label):
        def receive(event, tool, preview=None, args=None, **fields):
            if event == 'tool.progress':
                assert threading.current_thread() is thread
                emitted.append({'event': event, 'tool': tool, **fields})
            public(event, tool, preview, args, **fields)
        agent = SimpleNamespace(quiet_mode=True, tool_start_callback=None,
            tool_progress_callback=receive, _checkpoint_mgr=SimpleNamespace(enabled=False),
            _touch_activity=lambda *_: None, _tool_guardrails=ToolCallGuardrailController(),
            _public_tool_intents={'call-' + label: '检查进度'})

        ref = _ToolCallRef(tool_name, {'label': label}, 'task', 'call-' + label, [])
        result = _dispatch_authorized_once(agent, _ManagedToolResult(None, {}, [], False, False),
            ref, execute=lambda args: registry.get_entry(tool_name).handler(args), scope_block=None,
            display_index=None, begin_execution=None, authorization_gate=None)
        result = json.loads(result)['result']
        assert result == label

    try:
        registered = register_mcp_servers({server_name: {'command': sys.executable, 'args': ['-B', str(script)], 'timeout': 60}})
        registered = [name for name in registered if mcp_tool._mcp_tool_server_names.get(name) == server_name]
        assert len(registered) == 1, registered
        tool_name = registered[0]
        assert registry.get_entry(tool_name) is not None
        await asyncio.wait_for(asyncio.gather(asyncio.to_thread(invoke, 'a'),
                                              asyncio.to_thread(invoke, 'b')), 60)
        await asyncio.sleep(0)
        for call_id in ('call-a', 'call-b'):
            events = [event for event in emitted if event['tool_call_id'] == call_id]
            assert [event['progress'] for event in events] == [1, 2]
            assert all(event['total'] == 2 for event in events)
        assert len(emitted) == 4 and 'private' not in json.dumps(emitted)
        activity = adapter._run_statuses['run']['activity_events']
        assert {event['tool_call_id'] for event in activity if event['event'] == 'tool.progress'} == {'call-a', 'call-b'}
        assert all(event['progress'] == 2 for event in activity if event['event'] == 'tool.progress')
        assert 'private' not in json.dumps(activity)
        scope = adapter._run_idempotency_scope(SimpleNamespace(headers={}))
        stored = adapter._run_idempotency_store.status_for_run(scope, 'run')
        assert stored['status']['activity_events'] == activity
    finally:
        shutdown_mcp_servers(names={server_name})
        if loop.is_running():
            loop.call_soon_threadsafe(loop.stop)
        thread.join(3)
        assert not thread.is_alive()
        if not loop.is_closed():
            loop.close()


@pytest.fixture
def native_run(tmp_path):
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from gateway.platforms.api_server_run_idempotency import RunIdempotencyStore
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    adapters = []

    def create():
        adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
        adapter._run_idempotency_store.close()
        adapter._run_idempotency_store = RunIdempotencyStore(str(tmp_path / 'runs.db'))
        adapters.append(adapter)
        return adapter
    yield create
    for adapter in adapters:
        adapter._run_idempotency_store.close()
    reset_hermes_home_override(token)


async def frame(response):
    while True:
        line = await asyncio.wait_for(response.content.readline(), 60)
        assert line, 'Native SSE ended before its authoritative snapshot'
        if line.startswith(b'data: '):
            return json.loads(line[6:])


def reserve(adapter, status='running', **fields):
    scope = adapter._run_idempotency_scope(SimpleNamespace(headers={}))
    initial = adapter._set_run_status('run', status, **fields)
    adapter._run_idempotency_store.reserve(scope, 'request', 'fingerprint', 'run', initial)
    adapter._run_idempotency_ids.add('run')
    adapter._run_owners['run'] = scope


@pytest.mark.asyncio
async def test_native_snapshots_recover_parallel_activity_and_offline_terminal(native_run):
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    adapter = native_run()
    reserve(adapter)
    callback = adapter._make_run_event_callback('run', asyncio.get_running_loop())
    for name in ('a', 'b'):
        callback('tool.started', 'mcp_progress', 'private preview', {'secret': 'hidden'},
                 tool_call_id='call-' + name, public_intent='检查进度')
        callback('subagent.start', goal='检查资料', subagent_id='child-' + name)
        callback('subagent_progress', subagent_id='child-' + name, tool_count=2,
                 output_tail='/tmp/private https://private.invalid')
    await asyncio.sleep(0)
    app = web.Application()
    app.router.add_get('/v1/runs/{run_id}/events', adapter._handle_run_events)
    async with TestClient(TestServer(app)) as client:
        first = await client.get('/v1/runs/run/events?after_seq=0')
        second = await client.get('/v1/runs/run/events?after_seq=99999')
        a, b = await frame(first), await frame(second)
        assert a['event'] == b['event'] == 'run.snapshot'
        assert a['seq'] == b['seq'] > 0
        assert a['activity_events'] == b['activity_events']
        assert {e['subagent_id'] for e in a['activity_events'] if e['event'] == 'subagent.progress'} == {'child-a', 'child-b'}
        assert 'private' not in json.dumps(a['activity_events'])
        callback('tool.progress', 'mcp_progress', tool_call_id='call-b', progress=1, total=2)
        x, y = await frame(first), await frame(second)
        assert x == y and x['seq'] > a['seq'] and x['tool_call_id'] == 'call-b'
        first.close()
        second.close()
        terminal = adapter._set_run_status('run', 'completed', output='durable result')
        terminal_updated_at = terminal['updated_at']
    # A new adapter has no live stream, task or agent. The same durable authority must settle it.
    restarted = native_run()
    app = web.Application()
    app.router.add_get('/v1/runs/{run_id}/events', restarted._handle_run_events)
    async with TestClient(TestServer(app)) as client:
        response = await client.get('/v1/runs/run/events?after_seq=0')
        snapshot = await frame(response)
        assert snapshot['run']['status'] == 'completed'
        assert snapshot['run']['output'] == 'durable result'
        assert snapshot['run']['updated_at'] == terminal_updated_at
        assert snapshot['seq'] > x['seq']
        assert (await response.content.read()).replace(b': stream closed\n\n',b'') == b'\n'


@pytest.mark.asyncio
async def test_native_restart_denies_orphaned_approval_without_replaying_action(native_run):
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    adapter = native_run()
    reserve(adapter, 'waiting_for_approval', approval={'request_id': 'approval', 'question': 'Allow action?'})
    restarted = native_run()
    app = web.Application()
    app.router.add_get('/v1/runs/{run_id}/events', restarted._handle_run_events)
    async with TestClient(TestServer(app)) as client:
        snapshots = []
        for cursor in (0, 99999):
            async with client.get('/v1/runs/run/events?after_seq=' + str(cursor)) as response:
                snapshots.append(await frame(response))
        one, two = snapshots
        assert one['run']['status'] == two['run']['status'] == 'interrupted'
        assert one['seq'] == two['seq']
        assert one['run']['approval_results'] == [
            {'request_id': 'approval', 'question': 'Allow action?', 'choice': 'deny', 'reason': 'interrupted'}]
        assert 'approval' not in one['run']
        assert not restarted._active_run_agents and not restarted._active_run_tasks


def test_native_dispatch_binds_same_name_intent_to_exact_call_ids():
    from agent.tool_executor import _dispatch_authorized_once, _ManagedToolResult, _ToolCallRef
    from agent.tool_guardrails import ToolCallGuardrailController
    observed = []
    agent = SimpleNamespace(quiet_mode=True, tool_start_callback=None,
        tool_progress_callback=lambda *args, **kw: observed.append((args, kw)),
        _checkpoint_mgr=SimpleNamespace(enabled=False), _touch_activity=lambda *_: None,
        _tool_guardrails=ToolCallGuardrailController(),
        _public_tool_intents={'call-a': '检查第一份资料', 'call-b': '检查第二份资料'})
    for call_id in ('call-a', 'call-b'):
        ref = _ToolCallRef('mcp_progress', {}, 'task', call_id, [])
        def execute(_):
            if call_id == 'call-b':
                raise RuntimeError('synthetic tool failure')
            return 'completed'
        def dispatch():
            return _dispatch_authorized_once(agent, _ManagedToolResult(None, {}, [], False, False),
                ref, execute=execute, scope_block=None, display_index=None,
                begin_execution=None, authorization_gate=None)
        if call_id == 'call-b':
            with pytest.raises(RuntimeError, match='synthetic tool failure'):
                dispatch()
        else:
            assert dispatch() == 'completed'
    assert [(kw['tool_call_id'], kw['public_intent']) for _, kw in observed] == [
        ('call-a', '检查第一份资料'), ('call-b', '检查第二份资料')]


@pytest.mark.asyncio
async def test_stopped_loop_journal_lazy_stream_sweep_and_session_state_errors(native_run):
    import ast
    import time
    from pathlib import Path
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    from gateway.platforms.api_server_runs import _model_usage_journal

    # 1. _model_usage_journal returns immediately without blocking when loop is not running.
    stopped_loop = asyncio.new_event_loop()
    try:
        journal_fn = _model_usage_journal(SimpleNamespace(), SimpleNamespace(run_id='r', put_event=lambda e: None), stopped_loop)
        assert journal_fn({'attempt_id': 'stopped-1'}) is None
    finally:
        stopped_loop.close()

    # 2. Lazy _RunStream creation records _run_streams_created, and _sweep_orphaned_runs_once sweeps interrupted/expired.
    adapter = native_run()
    reserve(adapter, 'interrupted')
    restarted = native_run()
    for rid, st in (('run_expired', 'expired'), ('run_interrupted', 'interrupted')):
        restarted._set_run_status(rid, st)
        restarted._run_statuses[rid]['updated_at'] = time.time() - restarted._RUN_STATUS_TTL - 10
    app = web.Application()
    app.router.add_get('/v1/runs/{run_id}/events', restarted._handle_run_events)
    async with TestClient(TestServer(app)) as client:
        resp = await client.get('/v1/runs/run/events?after_seq=0')
        await frame(resp)
        resp.close()
    assert 'run' in restarted._run_streams and 'run' in restarted._run_streams_created
    restarted._run_statuses['run']['updated_at'] = time.time() - restarted._RUN_STATUS_TTL - 10
    restarted._run_streams_created['run'] = time.time() - restarted._RUN_STATUS_TTL - 10
    restarted._sweep_orphaned_runs_once(time.time())
    assert 'run' not in restarted._run_streams
    assert not ({'run', 'run_expired', 'run_interrupted'} & restarted._run_statuses.keys())

    # 3. run_api.activity_session_state returns 503 when db is None and 404 when session is missing.
    root = Path(__file__).resolve().parents[2]
    src = (root / 'integrations/hermes/personal_aios/run_api.py').read_text()
    tree = ast.parse(src)
    top_fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'activity_session_state')
    cls_node = next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == 'PersonalAIOSAPIServer')
    route_fn = next(n for n in cls_node.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'activity_session_state')
    route_fn.name = '_route_activity_session_state'
    ns = {'asyncio': asyncio, 'web': web}
    exec(compile(ast.Module(body=[top_fn, route_fn], type_ignores=[]), '<session_state>', 'exec'), ns)

    state_holder = {'db': None}
    srv = SimpleNamespace(
        _check_auth=lambda req: None,
        _ensure_session_db_async=lambda: asyncio.sleep(0, result=state_holder['db']),
    )
    app2 = web.Application()
    async def handle(req):
        return await ns['_route_activity_session_state'](srv, req)
    app2.router.add_get('/v1/paios/sessions/{session_id}/state', handle)
    async with TestClient(TestServer(app2)) as client:
        assert (await client.get('/v1/paios/sessions/s1/state')).status == 503
        state_holder['db'] = SimpleNamespace(
            resolve_resume_session_id=lambda sid: sid,
            get_session=lambda sid: None if sid == 'missing' else {'id': sid, 'ended_at': None, 'end_reason': None},
        )
        assert (await client.get('/v1/paios/sessions/missing/state')).status == 404
        ok = await client.get('/v1/paios/sessions/s1/state')
        assert ok.status == 200 and (await ok.json()) == {'session': {'id': 's1', 'ended_at': None, 'end_reason': None}}
