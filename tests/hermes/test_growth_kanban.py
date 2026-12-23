"""Product main-agent backlog registration through the unchanged native Kanban owner."""
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest

from test_cloud_init import cloud, home, INTEGRATION, PRODUCT_CONFIG, load


@pytest.fixture
def native_board(home, monkeypatch):
    monkeypatch.setenv('HERMES_HOME', str(home))
    # Native boards are shared across profiles; pin this fixture's board to its own temporary home.
    monkeypatch.setenv('HERMES_KANBAN_HOME', str(home))
    monkeypatch.setenv('HERMES_PROFILE', 'default')
    for name in ('HERMES_KANBAN_TASK', 'HERMES_KANBAN_RUN_ID', 'HERMES_KANBAN_DB',
                 'HERMES_KANBAN_BOARD', 'HERMES_DELEGATED_CHILD_CONTEXT'):
        monkeypatch.delenv(name, raising=False)
    cloud.initialize(home, INTEGRATION, PRODUCT_CONFIG)
    config = load(home)
    from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
    from hermes_cli.profiles import list_profiles
    from model_tools import get_tool_definitions
    from tools import kanban_tools  # noqa: F401 - native registration
    kb._INITIALIZED_PATHS.clear()
    kb.init_db()
    profiles = list_profiles()
    assert any(profile.name == 'default' for profile in profiles)
    tools = get_tool_definitions(enabled_toolsets=['kanban'], quiet_mode=True, skip_tool_search_assembly=True)
    gateway = Path(__file__).parents[2] / '01-product-half-finished/backend/services/personal-aios-integration/src/capability/gateway.ts'
    selected = subprocess.run(['node', '--input-type=module', '-e', '''
      import {readFileSync} from 'node:fs';
      const {CapabilityGateway}=await import(process.argv[1]);
      const gateway=new CapabilityGateway({},async()=>({action:'allow'}),new Map());
      const tools=gateway.modelTools({principal_id:'owner',scope:'owner',native:{conversation:true,grant_toolsets:[]}},
        JSON.parse(readFileSync(0,'utf8')));
      process.stdout.write(JSON.stringify(tools));
    ''', gateway.as_uri()], input=json.dumps(tools), text=True, capture_output=True, check=True)
    tools = json.loads(selected.stdout)
    agent = SimpleNamespace(platform='api_server', tools=tools, enabled_toolsets=config['platform_toolsets']['api_server'],
        valid_tool_names={tool['function']['name'] for tool in tools})
    return config, agent, kb, kbc


def test_initialized_main_can_record_unrepairable_issue_and_read_receipt(native_board):
    config, main, kb, kbc = native_board
    from tools.registry import registry
    assert config['kanban']['dispatch_in_gateway'] is False
    for platform in ('api_server', 'api_server_background', 'cron'):
        assert 'kanban' in config['platform_toolsets'][platform]
    assert 'kanban' in main.enabled_toolsets
    assert main.valid_tool_names == {'kanban_create', 'kanban_list', 'kanban_show'}
    assert 'kanban_create' in main.valid_tool_names
    receipt = json.loads(registry.dispatch('kanban_create', {
        'title': 'Cannot repair: fixture endpoint contract mismatch',
        'body': 'Observed failure: schema version mismatch. Tried local retry; needs owner repair.',
        'assignee': 'default', 'initial_status': 'blocked',
        'idempotency_key': 'growth-unrepairable-fixture',
    }))
    assert receipt['ok'] is True and receipt['status'] == 'blocked'
    print('native kanban receipt:', json.dumps(receipt, sort_keys=True))
    tid = receipt['task_id']
    conn = kbc.connect()
    try:
        task = kb.get_task(conn, tid)
        assert task.assignee == 'default' and task.created_by == 'default'
        assert task.status == 'blocked' and 'schema version mismatch' in task.body
        assert kb.latest_run(conn, tid) is None
    finally:
        conn.close()
    assert 'kanban_list' in main.valid_tool_names
    listed = json.loads(registry.dispatch('kanban_list', {'status': 'blocked'}))
    assert tid in {task['id'] for task in listed['tasks']}
    assert 'kanban_show' in main.valid_tool_names
    shown = json.loads(registry.dispatch('kanban_show', {'task_id': tid}))
    assert shown['task']['id'] == tid
    assert not {'kanban_complete', 'kanban_unblock', 'kanban_request_review', 'terminal'} & main.valid_tool_names


@pytest.mark.parametrize('product_catalog', [False, True])
def test_delegated_child_still_cannot_mutate_native_board(native_board, product_catalog):
    _, main, kb, kbc = native_board
    from agent.delegation_context import delegated_child_context, is_dispatcher_owned_worker_context
    from tools.delegate_tool_toolsets import _resolve_child_toolsets
    from model_tools import get_tool_definitions
    from tools.registry import registry
    parent = main if product_catalog else SimpleNamespace(enabled_toolsets=['kanban'])
    enabled, disabled = _resolve_child_toolsets(parent, ['kanban'], 'leaf')
    assert 'kanban' not in enabled and 'kanban' in disabled
    with delegated_child_context():
        assert not is_dispatcher_owned_worker_context()
        assert not get_tool_definitions(enabled_toolsets=['kanban'], quiet_mode=True, skip_tool_search_assembly=True)
        rejected = json.loads(registry.dispatch('kanban_create', {
            'title': 'must not land', 'assignee': 'default', 'initial_status': 'blocked'}))
        assert rejected.get('error')
        conn = kbc.connect()
        try:
            with pytest.raises(PermissionError, match='delegate_task'):
                kb.create_task(conn, title='direct write must not land', assignee='default')
        finally:
            conn.close()
    conn = kbc.connect()
    try:
        assert kb.list_tasks(conn) == []
    finally:
        conn.close()
