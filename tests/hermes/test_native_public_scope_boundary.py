"""Product hints cannot rewrite native identity, transcript choice or child inheritance."""
import asyncio
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


def test_hook_identity_uses_native_child_session():
    from agent.inline_tool_executors import tool_hook_ids
    agent = SimpleNamespace(session_id='native-child', _paios_tool_conversation='product-conversation',
                            _current_turn_id='turn-a', _current_api_request_id='request-a')
    assert tool_hook_ids(agent, 'task-a', 'call-a') == {
        'session_id': 'native-child', 'task_id': 'task-a', 'tool_call_id': 'call-a',
        'turn_id': 'turn-a', 'api_request_id': 'request-a'}


@pytest.mark.asyncio
async def test_native_run_preserves_requested_transcript_and_instructions(tmp_path, monkeypatch):
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from gateway.platforms import api_server_runs

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={'key': 'fixture-native-key'}))
    loaded, launches = [], []

    async def history(session):
        loaded.append(session)
        return [{'role': 'assistant', 'content': 'Profile-local earlier reply'}]

    async def execute(self, run, **kwargs):
        launches.append(run)

    adapter._conversation_history_for_session = history
    monkeypatch.setattr(api_server_runs, '_execute_run', execute)
    app = web.Application()
    app.router.add_post('/v1/runs', adapter._handle_runs)
    try:
        async with TestClient(TestServer(app)) as client:
            response = await client.post('/v1/runs', json={
                'input': 'Synthetic request', 'session_id': 'profile-local-transcript',
                'instructions': 'Profile-owned instructions', 'run_scope': 'guest',
                'guest_key': 'speaker-a'}, headers={
                    'Authorization': 'Bearer fixture-native-key',
                    'X-Hermes-Run-Contract': 'hermes.run.v2'})
            assert response.status == 202, await response.text()
            await asyncio.gather(*adapter._active_run_tasks.values())
        assert loaded == ['profile-local-transcript']
        assert len(launches) == 1
        run = launches[0]
        assert run.session_id == 'profile-local-transcript'
        assert run.agent_kwargs['ephemeral_system_prompt'] == 'Profile-owned instructions'
        assert run.conversation_history == [{'role': 'assistant', 'content': 'Profile-local earlier reply'}]
        assert 'run_scope' not in run.agent_kwargs and 'granted_toolsets' not in run.agent_kwargs
    finally:
        api_server_runs._close_run_state(adapter)
        adapter._close_cached_session_dbs()
