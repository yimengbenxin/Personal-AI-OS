"""Platform-bound selfcheck results use public native steer and durable receipts.

Platform origin/job/profile selection is exercised in Integration errand-delivery.
Native routing here uses exact run/agent ancestry, without product marker lookup.
"""
import json
import weakref
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from agent.interrupt_control import InterruptControlMixin
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
from gateway.platforms.api_server_run_idempotency import RunIdempotencyStore
from gateway.platforms.api_server_runs import _http_routes
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from tools import delegate_tool_registry as registry


RESULT = {'principal_id': 'p', 'job_id': 'phone-job', 'self_check_of': 'failure', 'answer': 'checked'}
HEADERS = {'Authorization': 'Bearer fixture-service'}
PATH = '/v1/runs/selfcheck-run/steer'
TEXT = json.dumps({'kind': 'selfcheck_result', 'result': RESULT}, sort_keys=True, separators=(',', ':'))
BODY = {'text': TEXT, 'amendment_id': 'source-result-once'}


@pytest.fixture
def native(tmp_path, monkeypatch):
    token = set_hermes_home_override(tmp_path)
    monkeypatch.setattr(registry, '_active_subagents', {})
    adapters = []

    def create(agent=None, status='running'):
        adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={'key': 'fixture-service'}))
        adapter._run_idempotency_store.close()
        adapter._run_idempotency_store = RunIdempotencyStore(str(tmp_path / 'runs.db'))
        adapter._run_owners['selfcheck-run'] = adapter._run_idempotency_scope(SimpleNamespace(headers=HEADERS))
        adapter._set_run_status('selfcheck-run', status)
        if agent is not None:
            adapter._active_run_agents['selfcheck-run'] = agent
        adapters.append(adapter)
        return adapter

    try:
        yield create
    finally:
        for adapter in adapters:
            adapter._run_idempotency_store.close()
        reset_hermes_home_override(token)


def child(sid, parent):
    agent = InterruptControlMixin()
    agent.session_id = 'shared-native-session'
    agent._delegate_parent_ref = weakref.ref(parent)
    registry._register_subagent({'subagent_id': sid, 'agent': agent})
    return agent


def app_for(adapter):
    app = web.Application()
    for method, path, handler in _http_routes(adapter):
        app.router.add_route(method, path, handler)
    return app


@pytest.mark.asyncio
async def test_exact_bound_run_routes_once_and_replays_receipt_after_restart(native):
    root, foreign_root = InterruptControlMixin(), InterruptControlMixin()
    target = child('selfcheck-child', root)
    wrong = child('other-run-child', foreign_root)
    deep = child('other-run-nested', wrong)
    adapter = native(root)
    async with TestClient(TestServer(app_for(adapter))) as client:
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        receipt = await response.json()
        assert response.status == 200, receipt
        assert receipt['accepted'] and receipt['delivered_to'] == 'delegate'
        assert receipt['delegate_task_ids'] == ['selfcheck-child']
        assert wrong._drain_pending_steer() is None and deep._drain_pending_steer() is None
        pending = registry._close_subagent_steering('selfcheck-child', target)
        assert json.loads(pending)['result'] == RESULT
        from tools.delegate_tool_child_run import _append_missed_steer
        entry = {'error': 'child finished at final boundary'}
        _append_missed_steer(entry, pending)
        assert json.loads(entry['missed_steer'])['result'] == RESULT
        adapter._set_run_status('selfcheck-run', 'completed')
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        assert response.status == 200 and await response.json() == receipt
        assert target._drain_pending_steer() is None
    async with TestClient(TestServer(app_for(native(status='completed')))) as client:
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        assert response.status == 200 and await response.json() == receipt
        changed = {**BODY, 'text': TEXT + ' changed source result'}
        response = await client.post(PATH, json=changed, headers=HEADERS)
        assert response.status == 409
        assert (await response.json())['error']['code'] == 'amendment_id_conflict'
        assert target._drain_pending_steer() is None


@pytest.mark.asyncio
async def test_definitive_unavailable_run_can_later_accept_the_same_amendment(native):
    adapter = native()
    async with TestClient(TestServer(app_for(adapter))) as client:
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        assert response.status == 409
        assert (await response.json())['error']['code'] == 'run_not_accepting_steer'
        root = InterruptControlMixin()
        adapter._active_run_agents['selfcheck-run'] = root
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        assert response.status == 200
        assert (await response.json())['delivered_to'] == 'parent_replan'
        assert json.loads(root._drain_pending_steer())['result'] == RESULT


@pytest.mark.asyncio
async def test_public_steer_service_auth_room_denial_and_wire_validation(native):
    root = InterruptControlMixin()
    async with TestClient(TestServer(app_for(native(root)))) as client:
        for headers in ({}, {'Authorization': 'HermesRoom fixture'}, {'Authorization': 'Bearer wrong'}):
            response = await client.post(PATH, json=BODY, headers=headers)
            assert response.status in {401, 403}
        for body in ({}, {'text': ''}, {**BODY, 'amendment_id': {}}, {**BODY, 'text': ' '}):
            response = await client.post(PATH, json=body, headers=HEADERS)
            assert response.status == 400
        assert root._drain_pending_steer() is None


@pytest.mark.asyncio
async def test_closed_bound_run_is_an_explicit_error(native):
    root = InterruptControlMixin()
    async with TestClient(TestServer(app_for(native(root, status='completed')))) as client:
        response = await client.post(PATH, json=BODY, headers=HEADERS)
        assert response.status == 409
        assert (await response.json())['error']['code'] == 'run_not_accepting_steer'
        assert root._drain_pending_steer() is None


@pytest.mark.asyncio
async def test_uncertain_native_amendment_never_requeues_the_result(native):
    from gateway.platforms.api_run_amendment import amend
    root = InterruptControlMixin()
    adapter = native(root)
    scope = adapter._run_idempotency_scope(SimpleNamespace(headers=HEADERS))

    def interrupted():
        raise RuntimeError('interrupted after durable intent')

    with pytest.raises(RuntimeError):
        amend(adapter._run_idempotency_store, scope, 'selfcheck-run', BODY['amendment_id'], TEXT, interrupted)
    async with TestClient(TestServer(app_for(adapter))) as client:
        for _ in range(2):
            response = await client.post(PATH, json=BODY, headers=HEADERS)
            assert response.status == 409
            assert (await response.json())['error']['code'] == 'amendment_delivery_uncertain'
        assert root._drain_pending_steer() is None
