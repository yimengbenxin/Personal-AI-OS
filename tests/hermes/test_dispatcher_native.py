"""Native dispatcher lifecycle checks against the exported patched producer.

These use deterministic workers. They do not establish real-model task semantics.
"""
import concurrent.futures
import json
import threading
from types import SimpleNamespace

import pytest

from agent.tool_call_budget import ToolCallBudget, claim_tool_call, inject_milestones
from gateway.platforms.api_run_amendment import amend
from gateway.platforms.api_server_run_idempotency import RunIdempotencyStore
from hermes_constants import reset_hermes_home_override, set_hermes_home_override


@pytest.mark.parametrize('arguments', [{'action': 'list'}, {'action': 'create', 'build': True}])
def test_sequential_registry_preserves_host_owned_conversation(monkeypatch, arguments):
    from agent import tool_executor
    from agent.inline_tool_executors import tool_hook_ids
    import model_tools
    child = SimpleNamespace(session_id='child-transcript', _paios_tool_conversation='owner-conversation',
        quiet_mode=False, _context_engine_tool_names=set(), _memory_manager=None, valid_tool_names={'cronjob_manage'},
        enabled_toolsets=['cronjob'], disabled_toolsets=[], _current_turn_id='turn', _current_api_request_id='api')
    received = []
    def registry(name, args, task, **identity):
        received.append((name, args, task, identity))
        return json.dumps({'success': True})
    monkeypatch.setattr(model_tools, 'handle_function_call', registry)
    ref = tool_executor._ToolCallRef('cronjob_manage', arguments, 'task', 'call', [])
    dispatch = tool_executor._resolve_sequential_dispatch(child, ref, [])
    assert json.loads(dispatch.execute(arguments))['success'] is True
    name, args, task, identity = received[0]
    assert (name, args, task) == ('cronjob_manage', arguments, 'task')
    expected = tool_hook_ids(child, 'task', 'call')
    assert {key: identity[key] for key in ('session_id', 'tool_call_id', 'turn_id', 'api_request_id')} == {
        key: expected[key] for key in ('session_id', 'tool_call_id', 'turn_id', 'api_request_id')}
    assert child.session_id == 'child-transcript'


def test_task_tool_invocations_are_atomic_across_nested_tree():
    budget = ToolCallBudget(31, 5)
    agents = [SimpleNamespace(tool_call_budget=budget) for _ in range(4)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(lambda i: claim_tool_call(agents[i % 4]), range(100)))
    assert sum(result is None for result in results) == 31
    assert budget.used == 31
    messages = []
    for agent in agents:
        inject_milestones(agent, messages)
    assert sorted(n for a in agents for n in getattr(a, '_tool_call_milestones', [])) == []
    all_milestones = ''.join(m['content'] for m in messages)
    assert all(str(n) in all_milestones for n in (5, 10, 15, 20, 25, 30))


@pytest.mark.parametrize('background', [False, True])
def test_independent_delegate_tasks_have_fresh_budgets_and_nested_work_shares_them(tmp_path, monkeypatch, background):
    from run_agent import AIAgent
    from tools import delegate_tool as delegate
    import tools.delegate_tool_config as delegate_config
    token = set_hermes_home_override(tmp_path)
    (tmp_path / 'config.yaml').write_text('agent:\n  max_tool_calls: 3\n  tool_call_milestone_interval: 2\n')
    cfg = {'max_spawn_depth': 2, 'max_concurrent_children': 3}
    monkeypatch.setattr(delegate, '_load_config', lambda: cfg)
    monkeypatch.setattr(delegate_config, '_load_config', lambda: cfg)
    from tools import delegation_live_log
    monkeypatch.setattr(delegation_live_log, 'create_live_transcripts', lambda *a, **kw: (None, [], []))
    batches, agents = [], []
    # Capture the actual constructed tasks at the shared sync/async dispatch boundary.
    def dispatch(batch, detached):
        assert detached is background
        batches.append(batch)
        agents.extend(child for _, _, child in batch.children)
        return '{}'
    monkeypatch.setattr(delegate, '_run_batch', dispatch)
    try:
        parent = AIAgent(session_id='budget-owner', api_key='k', base_url='https://openrouter.ai/api/v1',
            provider='openrouter', api_mode='chat_completions', model='anthropic/claude-sonnet-4.6', platform='cli',
            quiet_mode=True, skip_context_files=True, skip_memory=True, save_trajectories=False, enabled_toolsets=['file'])
        agents.append(parent)
        assert (parent.tool_call_budget.maximum, parent.tool_call_budget.interval) == (3, 2)
        assert claim_tool_call(parent) is None
        dispatched = delegate.delegate_task(tasks=[{'goal': 'inspect first artifact'}, {'goal': 'inspect sibling artifact'}], parent_agent=parent, background=background)
        assert batches, dispatched
        first, sibling = (child for _, _, child in batches[0].children)
        assert first.tool_call_budget is not parent.tool_call_budget
        assert sibling.tool_call_budget is not first.tool_call_budget
        assert (first.tool_call_budget.maximum, first.tool_call_budget.interval) == (3, 2)
        assert claim_tool_call(first) is None
        nested = delegate._build_child_agent(task_index=0, goal='nested work', context=None, toolsets=None,
            model=None, max_iterations=4, task_count=1, parent_agent=first)
        agents.append(nested)
        assert nested.tool_call_budget is first.tool_call_budget
        assert [claim_tool_call(nested) for _ in range(3)][-1].startswith('Task tool-call cap reached')
        assert (first.tool_call_budget.used, sibling.tool_call_budget.used, parent.tool_call_budget.used) == (3, 0, 1)
        delegate.delegate_task(goal='later independent task', parent_agent=parent, background=background)
        later = batches[1].children[0][2]
        assert later.tool_call_budget.used == 0 and later.tool_call_budget is not first.tool_call_budget
        assert claim_tool_call(later) is None
        # Continuing/steering the same object cannot replenish the exhausted task.
        assert claim_tool_call(first).startswith('Task tool-call cap reached')
        assert 'depth limit reached' in delegate.delegate_task(goal='too deep', parent_agent=nested)
    finally:
        for agent in reversed(agents):
            agent.close()
        reset_hermes_home_override(token)


def test_targeted_stop_uses_original_session_after_parent_rebuild(monkeypatch):
    from tools import delegate_tool as delegate
    from tools import delegate_tool_registry as registry

    target, sibling = object(), object()
    registry._register_subagent({'subagent_id': 'target', 'owner_agent_session_id': 'parent-session', 'agent': target})
    registry._register_subagent({'subagent_id': 'sibling', 'owner_agent_session_id': 'parent-session', 'agent': sibling})
    interrupted = []
    monkeypatch.setattr(registry, 'request_hard_interrupt', lambda agent, reason: interrupted.append(agent) or True)
    try:
        owner = SimpleNamespace(session_id='parent-session')
        result = json.loads(delegate.delegate_task(action='stop', subagent_id='target', parent_agent=owner))
        assert result['status'] == 'interrupt_requested'
        assert interrupted == [target]
        foreign = SimpleNamespace(session_id='other-session')
        assert 'No live subagent' in delegate.delegate_task(action='stop', subagent_id='sibling', parent_agent=foreign)
        assert interrupted == [target]
    finally:
        registry._unregister_subagent('target')
        registry._unregister_subagent('sibling')


def test_amendment_receipt_survives_restart_and_pending_never_replays(tmp_path):
    path = str(tmp_path / 'native-runs.db')
    store = RunIdempotencyStore(path)
    calls = []
    receipt = {'object': 'hermes.run.steer', 'run_id': 'r', 'accepted': True,
               'amendment_id': 'a', 'delivered_to': 'delegate', 'delegate_task_ids': ['child']}
    assert amend(store, 'owner', 'r', 'a', 'new requirement', lambda: calls.append('a') or receipt) == receipt
    store.close()
    store = RunIdempotencyStore(path)
    assert amend(store, 'owner', 'r', 'a', 'new requirement', lambda: pytest.fail('duplicate delivery')) == receipt
    assert amend(store, 'owner', 'r', 'a', 'different requirement', lambda: None)['error'] == 'amendment_id_conflict'
    def interrupted():
        calls.append('pending')
        raise RuntimeError('transport interrupted after intent')
    with pytest.raises(RuntimeError):
        amend(store, 'owner', 'r', 'pending', 'keep this requirement', interrupted)
    assert amend(store, 'owner', 'r', 'pending', 'keep this requirement', lambda: pytest.fail('uncertain replay'))['error'] == 'amendment_delivery_uncertain'
    assert calls == ['a', 'pending']
    store.close()


def test_definite_pre_delivery_refusal_can_reconcile_without_replaying_uncertainty(tmp_path):
    store = RunIdempotencyStore(str(tmp_path / 'native-runs.db'))
    text = '  preserve the changed requirement\n'
    assert amend(store, 'owner', 'r', 'a', text, lambda: {'error':'run_not_accepting_steer'})['error'] == 'run_not_accepting_steer'
    receipt = {'accepted':True, 'amendment_id':'a', 'delivered_to':'parent_replan'}
    assert amend(store, 'owner', 'r', 'a', text, lambda: receipt) == receipt
    assert amend(store, 'owner', 'r', 'a', text, lambda: pytest.fail('delivered requirement replayed')) == receipt
    store.close()


@pytest.mark.asyncio
async def test_approval_waiting_amendment_preserves_approval_and_exact_run_child(tmp_path, monkeypatch):
    import weakref
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from tools import delegate_tool_registry as registry
    token = set_hermes_home_override(tmp_path)
    class Agent:
        session_id = 'same-conversation'
        def __init__(self): self.received = []
        def steer(self, text): self.received.append(text); return True
    root, sibling, child, foreign = Agent(), Agent(), Agent(), Agent()
    child._delegate_parent_ref = weakref.ref(root)
    foreign._delegate_parent_ref = weakref.ref(sibling)
    for sid, agent in [('target-child',child),('other-run-child',foreign)]:
        monkeypatch.setitem(registry._active_subagents, sid, {'agent':agent, 'accepting_steer':True,
            'owner_agent_session_id':'same-conversation'})
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    adapter._run_idempotency_store = RunIdempotencyStore(str(tmp_path / 'native-runs.db'))
    adapter._active_run_agents['target-run'] = root
    adapter._run_owners['target-run'] = adapter._run_idempotency_scope(SimpleNamespace(headers={}))
    approval = {'request_id':'approval-1', 'question':'Approve the pending action?', 'expires_at_ms':9999999999999}
    adapter._set_run_status('target-run','waiting_for_approval',approval=approval)
    app = web.Application()
    app.router.add_post('/v1/runs/{run_id}/steer', adapter._handle_steer_run)
    text = '  revised requirement\n'
    try:
        async with TestClient(TestServer(app)) as client:
            response = await client.post('/v1/runs/target-run/steer',json={'text':text,'amendment_id':'a'})
            receipt = await response.json()
            assert response.status == 200, receipt
            assert receipt['delivered_to'] == 'delegate' and receipt['delegate_task_ids'] == ['target-child']
            assert child.received == [text] and foreign.received == [] and root.received == []
            assert adapter._run_statuses['target-run']['status'] == 'waiting_for_approval'
            assert adapter._run_statuses['target-run']['approval'] == approval
            assert adapter._run_statuses['target-run'].get('approval_results',[]) == []
            # A transport retry after native completion still returns its durable success without delivery again.
            adapter._set_run_status('target-run','completed')
            response = await client.post('/v1/runs/target-run/steer',json={'text':text,'amendment_id':'a'})
            assert response.status == 200 and await response.json() == receipt
            assert child.received == [text]
    finally:
        adapter._run_idempotency_store.close()
        reset_hermes_home_override(token)


def test_api_history_reload_holds_the_native_lease_even_without_waiting(tmp_path):
    from agent.turn_facade_lease import admit_durable_turn_lease
    from hermes_state import SessionDB
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    db.append_message('owner', 'user', 'new owner input after caller snapshot')
    db.append_message('owner', 'assistant', 'new owner reply')
    # Admission can succeed immediately after another writer finished. Its old snapshot must be discarded.
    agent = SimpleNamespace(session_id='owner', platform='api_server', _session_db=db,
                            _api_reload_session_history=True, _emit_status=lambda text: None,
                            _liveness_activity_lock=threading.RLock)
    original = db.get_messages_as_conversation
    def read_under_lease(*args, **kwargs):
        assert agent._active_session_turn_lease_holder
        return original(*args, **kwargs)
    db.get_messages_as_conversation = read_under_lease
    admission = None
    try:
        admission = admit_durable_turn_lease(agent, session_id='owner', relay_turn_id='resume',
            task_context={'session_id':'owner', 'platform':'api_server'},
            conversation_history=[{'role':'user', 'content':'old snapshot'}])
        assert admission.early_result is None
        assert [m['content'] for m in admission.conversation_history] == [
            'new owner input after caller snapshot', 'new owner reply']
    finally:
        if admission and admission.lease:
            admission.lease.release()
        db.close()
