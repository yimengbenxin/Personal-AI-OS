"""Generic native ingress, completion delivery and lease contracts.

Product selfcheck policy lives in Integration capability-wiring/errand-delivery tests.
"""
import json
from types import SimpleNamespace

import pytest

from gateway.platforms.api_run_delegation import RunDelegation
from agent.turn_context import _stage_turn_user_message


@pytest.fixture(autouse=True)
def isolated_native_home(tmp_path):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    try:
        yield
    finally:
        reset_hermes_home_override(token)


def test_system_ingress_has_real_role():
    row, _ = _stage_turn_user_message(SimpleNamespace(), 'native evidence', None, None, None, None, None,
                                     message_role='system')
    assert row['role'] == 'system'


@pytest.mark.parametrize('prior', [{}, {'turn_exit_reason': ''}])
def test_native_failure_reason_retains_the_actual_error(prior):
    from gateway.platforms.api_server_runs import _native_run_body
    body = _native_run_body({'run_id': 'failed', 'status': 'failed', 'error': 'model step 1 provider disconnected', **prior},
                            'hermes.run.v2')
    assert body['turn_exit_reason'] == 'model step 1 provider disconnected'


def test_system_completion_busy_retry_and_durable_dedup(tmp_path, monkeypatch):
    from hermes_state import SessionDB
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools import async_delegation as native, delegate_tool
    from agent.tool_call_budget import ToolCallBudget
    token = set_hermes_home_override(tmp_path)
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    agent = SimpleNamespace(session_id='owner', _session_db=db, _interrupt_requested=False,
                            _paios_delegate_toolsets=['file'], tool_call_budget=ToolCallBudget(30, 5))
    bridge = RunDelegation(agent, lambda waiting: None)
    calls, attempts = [], []
    monkeypatch.setattr(delegate_tool, 'delegate_task', lambda **kw: calls.append(kw) or '{"status":"dispatched"}')
    try:
        handle = native.dispatch_async_delegation_batch(goals=['task'], context=None, toolsets=None,
            role='leaf', model=None, session_key='owner', parent_session_id='owner',
            runner=lambda: {'results': [{'task_index': 0, 'status': 'failed', 'error': 'evidence', 'session_id': 'child'}]},
            completion_callback=bridge.callback)
        def resume(text, history):
            attempts.append(text)
            if len(attempts) == 1:
                return {'failure_reason': 'session_busy', 'messages': history}
            assert calls == []
            db.append_message('owner', 'system', text)
            return {'completed': True, 'messages': history}
        bridge.resume({'messages': []}, resume)
        assert len(attempts) == 2 and calls == []
        assert attempts[0] == attempts[1]
        assert 'status=failed' in attempts[0] and 'evidence' in attempts[0]
        assert db._read_one('SELECT delivery_state FROM async_delegations WHERE delegation_id=?', (handle['delegation_id'],))[0] == 'delivered'
        bridge.callback({'type': 'async_delegation', 'delegation_id': handle['delegation_id']})
        bridge.resume({'messages': []}, lambda *_: pytest.fail('duplicate must not enter'))
        assert calls == []
    finally:
        db.close()
        reset_hermes_home_override(token)


def test_async_delegation_wait_does_not_hold_conversation_lease(tmp_path):
    import threading
    from agent.turn_facade_lease import admit_durable_turn_lease
    from hermes_state import SessionDB
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools import async_delegation as native
    token = set_hermes_home_override(tmp_path)
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    agent = SimpleNamespace(session_id='owner', platform='api_server', _session_db=db,
        _paios_delegate_toolsets=['file'], _api_reload_session_history=True,
        _emit_status=lambda text: None, _liveness_activity_lock=threading.RLock)
    bridge = RunDelegation(agent, lambda waiting: None)
    release = threading.Event()
    handles = []
    def dispatch():
        handle = native.dispatch_async_delegation_batch(goals=['Inspect source failure'], context='Existing evidence only',
            role='leaf', toolsets=None, model=None, session_key='owner', parent_session_id='owner',
            runner=lambda: (release.wait(5) and {'results': [{'task_index': 0, 'status': 'failed'}]}),
            completion_callback=bridge.callback)
        handles.append(handle)
        return handle
    admission = None
    try:
        dispatch()
        assert handles[0]['status'] == 'dispatched' and bridge._live()
        admission = admit_durable_turn_lease(agent, session_id='owner', relay_turn_id='new-owner-turn',
            task_context={'session_id': 'owner', 'platform': 'api_server'}, conversation_history=[])
        assert admission.early_result is None and admission.lease is not None
        with native._DB_LOCK, native._transaction() as conn:
            payload = json.loads(conn.execute('SELECT task_json FROM async_delegations WHERE delegation_id=?',
                                             (handles[0]['delegation_id'],)).fetchone()[0])
        assert payload['goals'] == ['Inspect source failure']
        admission.lease.release()
        admission = None
        release.set()
        event = bridge.results.get(timeout=5)
        assert event['delegation_id'] == handles[0]['delegation_id']
        assert len(handles) == 1
    finally:
        release.set()
        if admission and admission.lease:
            admission.lease.release()
        db.close()
        reset_hermes_home_override(token)


def test_system_input_keeps_role_through_compaction_and_interrupted_admission():
    from agent.turn_context import reanchor_current_turn_user_idx
    from agent.conversation_loop import _restore_user_after_reference_handoff
    from agent.turn_facade_lease import carry_unadmitted_user_message
    messages = [{'role': 'user', 'content': 'owner speech'}, {'role': 'system', 'content': 'failure evidence'}]
    assert reanchor_current_turn_user_idx(messages, 'failure evidence', message_role='system') == 1
    assert reanchor_current_turn_user_idx(messages, 'rewritten system evidence', message_role='system') == -1
    assert _restore_user_after_reference_handoff(messages, 'failure evidence', message_role='system') is False
    assert _restore_user_after_reference_handoff(messages, 'restored failure', message_role='system') is True
    assert messages[-1]['role'] == 'system'
    early = {'interrupted': True, 'messages': []}
    carry_unadmitted_user_message(early, 'failure evidence', None, timestamp=None, display_kind=None,
        display_metadata=None, platform_id=None, message_role='system')
    assert early['messages'][0]['role'] == 'system'


def test_interim_uses_api_callback_without_acknowledging_final(tmp_path, monkeypatch):
    from hermes_state import SessionDB
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools import async_delegation as native
    import threading
    token = set_hermes_home_override(tmp_path)
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    agent = SimpleNamespace(session_id='owner', _session_db=db)
    bridge = RunDelegation(agent, lambda waiting: None)
    release = threading.Event()
    try:
        handle = native.dispatch_async_delegation_batch(goals=['fails', 'long sibling'], context=None,
            toolsets=None, role='leaf', model=None, session_key='owner', parent_session_id='owner',
            runner=lambda: (release.wait(5) and {'results': []}), completion_callback=bridge.callback)
        native.push_task_failure_notice(handle['delegation_id'], {'task_index': 0, 'status': 'failed'}, n_tasks=2)
        interim = bridge.results.get_nowait()
        assert interim['task_failure_notice'] is True
        monkeypatch.setattr(bridge, '_live', lambda: [])
        def ingest(text, history):
            db.append_message('owner', 'system', text)
            return {'messages': history}
        bridge.results.put(interim)
        bridge.resume({'messages': []}, ingest)
        assert db._read_one('SELECT delivery_state FROM async_delegations WHERE delegation_id=?',
                           (handle['delegation_id'],))[0] == 'pending'
    finally:
        release.set()
        db.close()
        reset_hermes_home_override(token)


@pytest.mark.parametrize('reason,is_user', [('explicit stop requested', True), ('watchdog timeout', False)])
def test_child_interrupt_attribution_uses_native_authority(reason, is_user):
    from tools.delegate_tool_child_run import _build_result_entry, _SchemaOutcome
    entry = _build_result_entry(SimpleNamespace(_tool_interrupt_reason=reason),
        {'interrupted': True, 'final_response': 'Operation interrupted.'}, 0, 1.0, _SchemaOutcome(None, None, [], 0))
    assert entry['cancelled_by_user'] is is_user and entry['interrupt_reason'] == reason
