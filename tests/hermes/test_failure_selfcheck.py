"""Generic native ingress, completion delivery and lease contracts.

Product selfcheck policy lives in Integration capability-wiring/errand-delivery tests.
"""
from types import SimpleNamespace

import pytest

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


def test_native_completion_deduplicates_across_replay_and_busy_sessions(tmp_path):
    import asyncio
    from gateway.wake import persist_delegation_delivery
    from hermes_state import SessionDB
    from hermes_state_errors import SessionTurnLeaseLostError

    db = SessionDB(tmp_path / 'state.db')
    peer = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    db.create_session('other', source='api_server')
    adapters = [SimpleNamespace(_ensure_session_db=lambda: db), SimpleNamespace(_ensure_session_db=lambda: peer)]
    event = {'type': 'async_delegation', 'delegation_id': 'deleg_12345678'}
    async def send(adapter, item=event):
        await persist_delegation_delivery(adapter, text='Completed work', session_id='owner', evt=item)
    async def concurrently():
        await asyncio.gather(*(send(adapter) for adapter in adapters))
    try:
        asyncio.run(concurrently())
        assert len(db.get_messages('owner')) == 1 and db.get_messages('other') == []
        assert db.acquire_session_turn_lease('owner', 'active-turn', wait_seconds=0)
        later = {**event, 'delegation_id': 'deleg_87654321'}
        try:
            with pytest.raises(SessionTurnLeaseLostError):
                asyncio.run(send(adapters[0], later))
        finally:
            db.release_session_turn_lease('owner', 'active-turn')
        asyncio.run(send(adapters[0], later))
        asyncio.run(send(adapters[1], later))
        assert len(db.get_messages('owner')) == 2
    finally:
        peer.close()
        db.close()

@pytest.mark.parametrize('reason,is_user', [('explicit stop requested', True), ('watchdog timeout', False)])
def test_child_interrupt_attribution_uses_native_authority(reason, is_user):
    from tools.delegate_tool_child_run import _build_result_entry, _SchemaOutcome
    entry = _build_result_entry(SimpleNamespace(_tool_interrupt_reason=reason),
        {'interrupted': True, 'final_response': 'Operation interrupted.'}, 0, 1.0, _SchemaOutcome(None, None, [], 0))
    assert entry['cancelled_by_user'] is is_user and entry['interrupt_reason'] == reason
