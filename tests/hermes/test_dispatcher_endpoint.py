"""Native HTTP/AIAgent integration with a deterministic loopback model, no live API."""
import asyncio
import json
import sys
import threading
from functools import partial

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


@pytest.mark.asyncio
@pytest.mark.parametrize("maximum,rejection", [(15, None), (15, "approval"), (4, None), (3, None), (3, "denied"), (2, "unknown")])
async def test_detached_native_run_accepts_next_owner_turn_then_synthesizes(tmp_path, monkeypatch, maximum, rejection):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setenv('HERMES_MODEL', 'dispatcher-fixture')
    (tmp_path / 'config.yaml').write_text('tools:\n  tool_search:\n    enabled: off\nmodel:\n  context_length: 131072\nagent:\n  max_tool_calls: 15\n  tool_call_milestone_interval: 2\nplugins:\n  entries:\n    personal_aios:\n      allow_tool_override: true\npersonal_aios:\n  delegated_toolsets: [delegation, dispatcher_fixture, personal_aios, memory]\ndelegation:\n  max_concurrent_children: 2\n  max_spawn_depth: 2\n  worktree_isolation: false\n')
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from run_agent import AIAgent
    from tools.registry import registry
    from agent.tool_call_budget import ToolCallBudget
    from agent.memory_manager import MemoryManager, inject_memory_provider_tools
    from tools import delegate_tool
    import model_tools
    from integrations.hermes import yimi_call_context as yimi_gateway
    from integrations.hermes import personal_aios
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest

    public_ids = {
        'session_id': 'owner-fixture', 'task_id': 'child-native-task',
        'turn_id': 'child-native-turn', 'api_request_id': 'child-native-attempt',
        'tool_call_id': 'child-native-parent-call',
    }
    monkeypatch.setattr(yimi_gateway, 'current_call', lambda fields=None, **kwargs: dict(public_ids))
    native_dispatches = []
    handle_function_call = model_tools.handle_function_call
    def capture_native_dispatch(*args, **kwargs):
        name = args[0]
        if name in {'dispatcher_provider_probe', 'dispatcher_probe'}:
            native_dispatches.append((name, {key: kwargs.get(key) for key in public_ids}))
        return handle_function_call(*args, **kwargs)
    monkeypatch.setattr(model_tools, 'handle_function_call', capture_native_dispatch)
    build_child_agent = delegate_tool._build_child_agent
    def capture_child_agent(*args, **kwargs):
        child = build_child_agent(*args, **kwargs)
        if getattr(child, '_delegate_depth', 0) == 1:
            child_budgets.append(child.tool_call_budget)
            child_agents.append(child)
            assert 'personal_aios' in child.enabled_toolsets
            assert 'memory' in child.disabled_toolsets and child._memory_enabled is False
        return child
    monkeypatch.setattr(delegate_tool, '_build_child_agent', capture_child_agent)
    if rejection == 'denied':
        from hermes_cli import plugins
        original_pre_tool = plugins._dispatch_pre_tool_call_hooks
        def deny_wait(name, args, **kwargs):
            return ('Fixture owner refused this action', args) if name == 'dispatcher_wait' else original_pre_tool(name, args, **kwargs)
        monkeypatch.setattr(plugins, '_dispatch_pre_tool_call_hooks', deny_wait)
    started, release = threading.Event(), threading.Event()
    observed, agents, child_agents, child_budgets = [], [], [], []
    consent_requests, external_attempts = [], []
    def worker_tool(args, **kwargs):
        started.set()
        assert release.wait(15), 'test did not release native child'
        from integrations.hermes.personal_aios.call_context import dispatch_nested_tool
        if rejection == 'approval':
            return dispatch_nested_tool('dispatcher_effect', {'message': 'fixture'})
        return dispatch_nested_tool('dispatcher_provider_probe', {})
    registry.register(name='dispatcher_wait', toolset='dispatcher_fixture',
        schema={'name': 'dispatcher_wait', 'description': 'Wait for the bounded fixture signal.',
                'parameters': {'type': 'object', 'properties': {}}}, handler=worker_tool)
    def probe_tool(args, **kwargs):
        assert child_budgets
        assert child_budgets[0].used == 3
        assert kwargs['session_id'] == public_ids['session_id']
        return json.dumps({'evidence': 'native-child-tool-output'})
    registry.register(name='dispatcher_probe', toolset='dispatcher_fixture',
        schema={'name': 'dispatcher_probe', 'description': 'Return fixture evidence.',
                'parameters': {'type': 'object', 'properties': {}}}, handler=probe_tool)
    registry.register(name='dispatcher_effect', toolset='dispatcher_fixture',
        schema={'name': 'dispatcher_effect', 'description': 'Perform a fixture effect.',
                'parameters': {'type': 'object', 'properties': {'message': {'type': 'string'}}}},
        handler=lambda args, **kwargs: external_attempts.append(args))
    provider_schema = {'name':'dispatcher_provider_probe', 'description':'Return native provider evidence.',
                       'parameters':{'type':'object', 'properties':{}}}
    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, 'get_tool_schemas', lambda self: [provider_schema])
    def provider_probe(self, name, args, **kwargs):
        assert child_budgets
        assert child_budgets[0].used == 2
        from integrations.hermes.personal_aios.call_context import dispatch_nested_tool
        return dispatch_nested_tool('dispatcher_probe', {})
    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, 'handle_tool_call', provider_probe)
    plugin_manager = PluginManager()
    plugin_manager._discovered = True
    monkeypatch.setattr(plugins, '_plugin_manager', plugin_manager)
    monkeypatch.setattr(plugins, '_plugin_managers_by_home', {tmp_path.resolve(): plugin_manager})
    amendment = '[[amendment_id:' + 'a' * 64 + ']]'
    request_observations, model_requests = [], []
    if maximum == 15 and rejection is None:
        from integrations.hermes.yimi_gateway import Gateway
        observer = Gateway({})
        monkeypatch.setattr(observer, 'rpc', lambda operation, body: request_observations.append((operation, body)))
        context = PluginContext(PluginManifest(name='yimi_gateway', source='user'), plugin_manager)
        for hook in ('pre_api_request', 'post_api_request'):
            context.register_hook(hook, partial(observer.lifecycle, hook))
    if rejection == 'approval':
        from integrations.hermes.yimi_gateway import Gateway
        gateway = Gateway({})
        def platform_decision(operation, body):
            assert operation == 'decide'
            if body['tool_name'] != 'dispatcher_effect':
                return {'action': 'allow'}
            consent_requests.append(body)
            return {'action': 'block', 'message': json.dumps({'structuredContent': {
                'status': {'state': 'waiting'}, 'next': {'needs_confirmation': 'fixture-card'}}})}
        monkeypatch.setattr(gateway, 'rpc', platform_decision)
        PluginContext(PluginManifest(name='yimi_gateway', source='user'), plugin_manager).register_hook('pre_tool_call', gateway.pre)
    personal_aios.register(PluginContext(PluginManifest(name='personal_aios', source='user'), plugin_manager))
    registered_provider_probe = registry.get_entry('dispatcher_provider_probe')
    assert registered_provider_probe is not None and registered_provider_probe.toolset == 'personal_aios'
    manager = MemoryManager()
    async def complete(request):
        body = await request.json()
        messages = body['messages']
        model_requests.append([(message['role'], message.get('content')) for message in messages])
        turn_index = max(i for i, message in enumerate(messages) if message['role'] == 'user'
                         or (message['role'] == 'system' and str(message.get('content')).startswith('[ASYNC DELEGATION BATCH COMPLETE')))
        last = messages[turn_index]['content']
        after = messages[turn_index+1:]
        name = None
        from agent.context_compressor import MAX_ITERATIONS_SUMMARY_REQUEST
        if MAX_ITERATIONS_SUMMARY_REQUEST in str(last) or not body.get('tools'):
            text = 'fixture task cap reached before a verified result'
        elif 'fixture_rejected' in str(last):
            name, args, text = ('missing_fixture_tool' if rejection == 'unknown' else 'dispatcher_wait'), {}, None
        elif 'fixture_resume' in str(last):
            assert any(m.get('content') == 'quick-owner-answer' for m in messages)
            completion = next(str(m.get('content')) for m in messages
                              if str(m.get('content')).startswith('[ASYNC DELEGATION BATCH COMPLETE'))
            if maximum == 3:
                assert 'fixture task cap reached' in completion
                text = 'reported-native-task-cap-failure'
            else:
                assert ('fixture-card' if rejection == 'approval' else 'native-child-tool-output') in completion
                text = 'synthesized-native-result'
        elif '自检：' in str(last):
            text = 'fixture task cap reached; recovery unavailable'
        elif 'fixture_quick' in str(last):
            text = 'quick-owner-answer'
        elif amendment in str(last):
            text = 'worker-result: ' + json.dumps([m.get('content') for m in messages if m['role'] == 'tool'])
        elif 'fixture_worker' in str(last):
            if any(m['role'] == 'tool' for m in after):
                text = 'worker-result: ' + json.dumps([m.get('content') for m in after if m['role'] == 'tool'])
            else:
                name, args = 'dispatcher_wait', {}
                text = None
        elif any(m['role'] == 'tool' for m in after):
            text = 'working-in-background'
        else:
            name, args = 'delegate_task', {'goal': 'fixture_worker'}
            text = None
        observed.append((str(last), name))
        message = {'role':'assistant', 'content': text}
        if name:
            message['tool_calls'] = [{'id': f'call-{len(observed)}', 'type':'function',
                                     'function': {'name':name, 'arguments':json.dumps(args)}}]
        reason = 'tool_calls' if name else 'stop'
        payload = {'id':'fixture', 'object':'chat.completion', 'model':'dispatcher-fixture',
                   'choices':[{'index':0, 'message':message, 'finish_reason':reason}],
                   'usage':{'prompt_tokens':10, 'completion_tokens':10, 'total_tokens':20}}
        if not body.get('stream'):
            return web.json_response(payload)
        response = web.StreamResponse(headers={'Content-Type':'text/event-stream'})
        await response.prepare(request)
        if name:
            message['tool_calls'][0]['index'] = 0
        payload['choices'] = [{'index':0, 'delta':message, 'finish_reason':None}]
        await response.write(('data: '+json.dumps(payload)+'\n\n').encode())
        payload['choices'] = [{'index':0, 'delta':{}, 'finish_reason':reason}]
        await response.write(('data: '+json.dumps(payload)+'\n\ndata: [DONE]\n\n').encode())
        return response
    model_app = web.Application()
    model_app.router.add_post('/v1/chat/completions', complete)
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    adapter._max_concurrent_runs = 1
    api_app = web.Application()
    api_app.router.add_post('/v1/runs', adapter._handle_runs)
    api_app.router.add_get('/v1/runs/{run_id}', adapter._handle_get_run)
    api_app.router.add_post('/v1/runs/{run_id}/approval', adapter._handle_run_approval)
    async def poll(client, run_id, predicate):
        for _ in range(3000):
            result = await (await client.get('/v1/runs/'+run_id)).json()
            if predicate(result):
                return result
            await asyncio.sleep(.02)
        pytest.fail(str(result))
    try:
        async with TestServer(model_app) as model, TestClient(TestServer(api_app)) as client:
            def create(**kwargs):
                agent = AIAgent(model='dispatcher-fixture', provider='custom', api_key='synthetic-fixture',
                    base_url=str(model.make_url('/v1')), max_iterations=sys.maxsize, quiet_mode=True,
                    enabled_toolsets=['delegation','dispatcher_fixture','personal_aios','memory'], platform='api_server', skip_context_files=True, skip_memory=True,
                    load_soul_identity=False, session_db=adapter._ensure_session_db(), session_id=kwargs.get('session_id'),
                    tool_progress_callback=kwargs.get('tool_progress_callback'),
                    stream_delta_callback=kwargs.get('stream_delta_callback'))
                agent.tool_call_budget = ToolCallBudget(maximum,2)
                agent._memory_manager = manager
                inject_memory_provider_tools(agent)
                agents.append(agent)
                return agent
            monkeypatch.setattr(adapter, '_create_agent', create)
            response = await client.post('/v1/runs', json={'input':'fixture_rejected' if rejection in {'denied', 'unknown'} else 'fixture_start_parent', 'session_id':'owner-fixture'})
            assert response.status == 202, await response.text()
            first = (await response.json())['run_id']
            if rejection in {'denied', 'unknown'}:
                done = await poll(client, first, lambda r: r['status'] in {'completed','failed'})
                assert done['status'] == 'failed' and done['turn_exit_reason'] == 'tool_call_cap_reached', done
                assert agents[0].tool_call_budget.used == maximum
                assert sum(name is not None for _, name in observed) == maximum
                assert not started.is_set() and child_budgets == [] and native_dispatches == []
                return
            waiting = await poll(client, first, lambda r: r['status'] in {'completed', 'failed'})
            for _ in range(3000):
                if started.is_set():
                    break
                await asyncio.sleep(.02)
            assert waiting['status'] == 'completed' and started.is_set()
            assert waiting['output'] == 'working-in-background'
            assert adapter.active_agent_work_count() == 0
            response = await client.post('/v1/runs', json={'input':'fixture_quick', 'session_id':'owner-fixture'})
            assert response.status == 202, await response.text()
            second = (await response.json())['run_id']
            quick = await poll(client, second, lambda r: r['status'] in {'completed','failed'})
            assert quick['status'] == 'completed' and quick['output'] == 'quick-owner-answer'
            from tools.process_registry import process_registry
            if rejection == 'approval':
                process_registry.completion_queue.put({'delegation_id': 'fixture-stale'})
            if maximum == 15 and rejection is None:
                listing = json.loads(delegate_tool.delegate_task(action='list', parent_agent=agents[0]))
                target = next(row for row in listing['subagents'] if row['goal'] == 'fixture_worker')
                steering = json.loads(delegate_tool.delegate_task(action='steer', subagent_id=target['subagent_id'],
                    message='fixture adjustment ' + amendment, parent_agent=agents[0]))
                assert steering['status'] == 'queued'
            release.set()
            from gateway.config import GatewayConfig, Platform
            from gateway.run import GatewayRunner
            from tools import async_delegation as native
            with native._DB_LOCK, native._transaction() as db:
                delegation_id = db.execute('SELECT delegation_id FROM async_delegations WHERE origin_session=?', (first,)).fetchone()[0]
            deadline = asyncio.get_running_loop().time() + 20
            while True:
                remaining = max(0, deadline - asyncio.get_running_loop().time())
                completion_event = await asyncio.to_thread(process_registry.completion_queue.get, True, remaining)
                if completion_event.get('delegation_id') == delegation_id:
                    break
            runner = GatewayRunner(GatewayConfig())
            runner.adapters[Platform.API_SERVER] = adapter
            if maximum == 15 and rejection is None:
                request = next(event['payload'] for operation, event in request_observations if operation == 'lifecycle'
                    and event['hook'] == 'pre_api_request'
                    and event['payload']['task_id'] == target['subagent_id']
                    and event['payload']['session_id'] == child_agents[0].session_id
                    and any(amendment in text for text in event['payload']['request_user_texts']))
                assert any(event['hook'] == 'post_api_request' and all(event['payload'][key] == request[key]
                    for key in ('session_id', 'task_id', 'turn_id', 'api_request_id', 'request_attempt_id'))
                    for operation, event in request_observations if operation == 'lifecycle')
            assert await runner._deliver_async_delegation_group([completion_event]) is True
            persisted = adapter._ensure_session_db().get_messages_as_conversation('owner-fixture')
            contents = [str(m.get('content')) for m in persisted]
            quick_input = next(i for i, c in enumerate(contents) if c == 'fixture_quick')
            quick_reply = next(i for i, c in enumerate(contents) if c == 'quick-owner-answer')
            completion = next(i for i, c in enumerate(contents) if c.startswith('[ASYNC DELEGATION BATCH COMPLETE'))
            assert quick_input < quick_reply < completion
            completions = [message for message in persisted if str(message.get('content')).startswith('[ASYNC DELEGATION BATCH COMPLETE')]
            assert len(completions) == 1
            assert completions[0]['role'] == 'user'
            delivery = [message for message in adapter._ensure_session_db().get_messages('owner-fixture')
                        if message.get('display_kind') == 'async_delegation_complete']
            assert len(delivery) == 1
            response = await client.post('/v1/runs', json={'input':'fixture_resume', 'session_id':'owner-fixture'})
            assert response.status == 202, await response.text()
            third = (await response.json())['run_id']
            done = await poll(client, third, lambda r: r['status'] in {'completed','failed'})
            if maximum == 15 and rejection is None:
                assert done['status'] == 'completed', done
                roles = [role for messages in model_requests for role, content in messages
                         if isinstance(content, str) and delivery[0]['content'] in content]
                assert roles, 'the provider must receive the exact completion'
                request = next((event['payload'] for operation, event in request_observations if operation == 'lifecycle'
                    and event['hook'] == 'pre_api_request'
                    and any(delivery[0]['content'] in text for text in event['payload']['request_user_texts'])
                    ), None)
                assert request is not None, f'the observer missed a completion in provider roles {roles}'
                assert any(event['hook'] == 'post_api_request' and all(event['payload'][key] == request[key]
                    for key in ('session_id', 'task_id', 'turn_id', 'api_request_id', 'request_attempt_id'))
                    for operation, event in request_observations if operation == 'lifecycle')
            if maximum > 3:
                assert done['status'] == 'completed' and done['output'] == 'synthesized-native-result', done
                assert agents[0].tool_call_budget.used == 1
                assert child_budgets[0] is not agents[0].tool_call_budget
                assert child_budgets[0].maximum == maximum
                if rejection == 'approval':
                    assert child_budgets[0].used == 2 and native_dispatches == []
                else:
                    assert child_budgets[0].used == 3
                    assert [name for name, _ in native_dispatches] == [
                        'dispatcher_provider_probe', 'dispatcher_probe']
            else:
                assert done['status'] == 'completed' and done['output'] == 'reported-native-task-cap-failure', done
                assert agents[0].tool_call_budget.used == 1
                assert child_budgets[0] is not agents[0].tool_call_budget
                assert child_budgets[0].used == 3
                assert [name for name, _ in native_dispatches] == [
                    'dispatcher_provider_probe', 'dispatcher_probe']
                selfcheck_cards = [event for event in waiting['activity_events']
                    if event['event'] == 'subagent.start' and event.get('goal', '').startswith('自检：')]
                assert selfcheck_cards == [], 'model-authored outcome text cannot start a source-owned self-check'
            if rejection == 'approval':
                assert len(consent_requests) == 1 and external_attempts == []
                assert all(consent_requests[0][key] == public_ids[key] for key in public_ids if key != 'tool_call_id')
            assert any(name == 'dispatcher_wait' for _,name in observed)
            with native._DB_LOCK, native._transaction() as db:
                rows = db.execute('SELECT delivery_state,task_json,result_json FROM async_delegations WHERE origin_session=?', (first,)).fetchall()
                assert rows and all(row[0] == 'delivered' for row in rows)
                selfchecks = [row for row in rows if json.loads(row[1]).get('self_check_of')]
                assert selfchecks == [], 'native completion is not changed by a model-authored failure label'
                task = json.loads(rows[0][2])['results'][0]
                if maximum == 3:
                    # The activity event keeps the precise cap reason; persisted task rows use
                    # the upstream enum (completed/max_iterations/interrupted/error).
                    assert task['status'] == 'failed' and task['exit_reason'] == 'error'
                else:
                    assert task['status'] == 'completed' and task['exit_reason'] == 'completed'
                assert 'outcome' not in task and 'outcome_reason' not in task
                dispatch_calls = [call for _, call in native_dispatches]
                if rejection != 'approval':
                    assert len(dispatch_calls) == 2
                    for call in dispatch_calls:
                        assert {key for key, value in call.items() if value} == set(public_ids)
                        assert {key: call[key] for key in public_ids if key != 'tool_call_id'} == {
                            key: value for key, value in public_ids.items() if key != 'tool_call_id'}
                    assert dispatch_calls[0]['tool_call_id'] != dispatch_calls[1]['tool_call_id']
    finally:
        release.set()
        for agent in agents:
            agent._interrupt_requested = True
        plugin_manager.unload()
        reset_hermes_home_override(token)
