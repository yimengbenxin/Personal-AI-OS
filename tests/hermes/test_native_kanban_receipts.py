"""Native storage owns tasks; the external producer publishes only its acknowledgement."""
import json

import pytest

from test_provider_context import native_runtime


@pytest.fixture
def kanban_producer(tmp_path, monkeypatch, native_runtime):
    from agent.secret_sources.registry import restore_registration, snapshot_registration
    from integrations.hermes import personal_aios
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
    from hermes_cli.plugins import PluginContext, PluginManifest, PluginManager
    from tools import kanban_tools
    from tools.registry import registry

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setenv('HERMES_KANBAN_HOME', str(tmp_path))
    monkeypatch.setenv('HERMES_PROFILE', 'default')
    monkeypatch.delenv('PAIOS_WORKSHOP_HOST', raising=False)
    for key in ('HERMES_KANBAN_TASK', 'HERMES_KANBAN_DB', 'HERMES_KANBAN_BOARD'):
        monkeypatch.delenv(key, raising=False)
    token = set_hermes_home_override(tmp_path)
    (tmp_path / 'config.yaml').write_text('toolsets: [kanban]\nplugins:\n  entries:\n    personal_aios:\n      allow_tool_override: true\n')
    schema = {'name': 'paios_open_reply', 'description': 'fixture',
              'parameters': {'type': 'object', 'properties': {}}}
    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, 'get_tool_schemas', lambda self: [schema])
    publications = []

    def request(self, path, body=None, **kwargs):
        assert path.endswith('/source-receipt'), path
        publications.append(body)
        return {'receipt_ref': 'synthetic-source-reference'}

    monkeypatch.setattr(personal_aios.PersonalAIOSProvider, '_request', request)
    manager = PluginManager(scope_key=str(tmp_path.resolve()))
    context = PluginContext(PluginManifest(name='personal_aios', source='user'), manager)
    previous_source = snapshot_registration('personal_aios')
    try:
        personal_aios.register(context)
        kb._INITIALIZED_PATHS.clear()
        kb.init_db()

        def create(args, call='create-call'):
            return json.loads(native_runtime.execute('kanban_create', args,
                lambda actual: registry.dispatch('kanban_create', actual), tool_call_id=call))

        yield create, publications, kb, kbc
    finally:
        manager.unload()
        restore_registration('personal_aios', snapshot_registration('personal_aios'), previous_source)
        reset_hermes_home_override(token)


def test_native_kanban_publishes_stored_identity_and_never_verifies_caller_claims(kanban_producer):
    create, publications, kb, kbc = kanban_producer
    args = {'title': 'Caller claims delivery succeeded', 'body': 'Caller claims recipient acknowledged it',
            'assignee': 'default', 'initial_status': 'blocked', 'idempotency_key': 'receipt-fixture'}
    result = create(args)
    assert result.get('ok') is True, result
    assert len(publications) == 1, 'the storage acknowledgement must reach the platform receipt authority'
    body = publications[0]
    assert body['source'] == 'native-kanban-create'
    assert body['task_id'] == 'task-host' and body['tool_call_id'] == 'create-call'
    receipt = body['receipt']
    assert receipt['status']['state'] == 'succeeded'
    assert receipt['effects'][0]['ref'] == result['task_id']
    assert receipt['effects'][0]['verification'] == 'service_ack'
    assert receipt['unknowns'] == [{'about': 'Caller task content',
        'why': 'Task storage does not verify the assertions in the caller title or body.'}]
    assert not receipt['content'], 'caller assertions must not become source-observed content'
    with kbc.connect_closing() as connection:
        stored = kb.get_task(connection, result['task_id'])
        assert stored.title == args['title'] and stored.body == args['body']
        assert stored.status == 'blocked'
    repeated = create(args, 'second-call')
    assert repeated['task_id'] == result['task_id']
    assert publications[1]['receipt'] == receipt


def test_failed_or_delegated_kanban_mutations_never_publish_a_storage_ack(kanban_producer):
    from agent.delegation_context import delegated_child_context

    create, publications, _, _ = kanban_producer
    assert create({'title': 'Invalid parameter', 'unknown_parameter': True})['error']
    with delegated_child_context():
        assert create({'title': 'Must not land', 'assignee': 'default'})['error']
    assert publications == []
