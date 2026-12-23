"""Generic native ingress, completion delivery and lease contracts.

Product selfcheck policy lives in Integration capability-wiring/errand-delivery tests.
"""
from types import SimpleNamespace

import pytest


@pytest.fixture(autouse=True)
def isolated_native_home(tmp_path):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(tmp_path)
    try:
        yield
    finally:
        reset_hermes_home_override(token)


@pytest.mark.parametrize('prior', [{}, {'turn_exit_reason': ''}])
def test_native_failure_reason_retains_the_actual_error(prior):
    from gateway.platforms.api_server_runs import _native_run_body
    body = _native_run_body({'run_id': 'failed', 'status': 'failed', 'error': 'model step 1 provider disconnected', **prior},
                            'hermes.run.v2')
    assert body['turn_exit_reason'] == 'model step 1 provider disconnected'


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


def test_api_server_delegation_defers_while_turn_lease_held_and_delivers_immediately_after(tmp_path):
    import asyncio
    import time
    from gateway.config import GatewayConfig, Platform
    from gateway.run import GatewayRunner
    from hermes_state import SessionDB
    from tools import async_delegation as ad

    db = SessionDB(tmp_path / 'state.db')
    db.create_session('owner', source='api_server')
    delegation_id = 'deleg_busy1234'
    now = time.time()
    ad._persist_dispatch({
        'delegation_id': delegation_id, 'session_key': '', 'origin_ui_session_id': '',
        'parent_session_id': 'owner', 'origin_session_id': 'owner', 'dispatched_at': now,
    })
    evt = {
        'type': 'async_delegation', 'delegation_id': delegation_id, 'origin_session_id': 'owner',
        'parent_session_id': 'owner', 'platform': 'api_server', 'chat_id': 'owner',
        'status': 'completed', 'completed_at': now, 'results': [{'status': 'completed'}],
    }
    ad._persist_completion(evt, {'results': [{'status': 'completed'}]})
    runner = GatewayRunner(GatewayConfig())
    runner.adapters[Platform.API_SERVER] = SimpleNamespace(
        supports_async_delivery=False, _ensure_session_db=lambda: db)
    text = f'[ASYNC DELEGATION COMPLETE — {delegation_id}]\nResult: 7000m'

    async def exercise():
        assert db.acquire_session_turn_lease('owner', 'active-turn', wait_seconds=0)
        try:
            for _ in range(12):
                delivered = await runner._deliver_completion_notification(text, evt)
                assert delivered is False
                runner._back_off_refused_completions([evt])
                assert evt.get('_watch_next_retry_at') == 0.0
                assert '_watch_retry_step' not in evt
                row = ad.get_durable_delegation(delegation_id)
                assert row is not None and row['delivery_attempts'] == 0 and row['delivery_state'] == 'pending'
        finally:
            db.release_session_turn_lease('owner', 'active-turn')
        assert await runner._deliver_completion_notification(text, evt) is True
        assert '_watch_busy_defer' not in evt
        row = ad.get_durable_delegation(delegation_id)
        assert row is not None and row['delivery_state'] == 'delivered'
        msgs = db.get_messages('owner')
        assert len(msgs) == 1 and '7000m' in msgs[0]['content']

    try:
        asyncio.run(exercise())
    finally:
        db.close()
