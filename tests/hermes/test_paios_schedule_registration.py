"""The native child gets the product schedule name without exposing core cronjob_manage."""
from types import SimpleNamespace


def test_register_adds_product_schedule_alias_for_child_toolset(monkeypatch, tmp_path):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from integrations.hermes.personal_aios import cron

    monkeypatch.delenv('PAIOS_STAGE', raising=False)
    monkeypatch.delenv('PAIOS_WORKSHOP_HOST', raising=False)
    token = set_hermes_home_override(tmp_path)
    try:
        registrations = []

        def register_tool(name, toolset, schema, handler, **kwargs):
            registrations.append((name, toolset, schema, handler, kwargs))
            return True

        context = SimpleNamespace(register_tool=register_tool,
            register_platform=lambda *args, **kwargs: None,
            register_platform_handler=lambda *args, **kwargs: None)
        cron.register(context, SimpleNamespace(_request=lambda *args: {}))

        by_name = {name: (toolset, schema, handler, kwargs)
                   for name, toolset, schema, handler, kwargs in registrations}
        core_toolset, core_schema, core_handler, _ = by_name['cronjob_manage']
        product_toolset, product_schema, product_handler, _ = by_name['paios_schedule']
        assert core_toolset == 'cronjob'
        assert product_toolset == 'paios_schedule'
        assert product_schema['name'] == 'paios_schedule'
        assert product_handler is core_handler
    finally:
        reset_hermes_home_override(token)


def test_admitted_child_uses_product_schedule_alias_and_native_cron_store(monkeypatch, tmp_path):
    import json
    import sys

    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from integrations.hermes import personal_aios, yimi_gateway
    from integrations.hermes.personal_aios import cron
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    from run_agent import AIAgent
    from tools.delegate_tool import _build_child_agent
    from cron.jobs import get_job, list_jobs

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setenv('HERMES_PROFILE', 'default')
    monkeypatch.delenv('PAIOS_STAGE', raising=False)
    monkeypatch.delenv('PAIOS_WORKSHOP_HOST', raising=False)
    (tmp_path / 'config.yaml').write_text(
        'tools:\n  tool_search:\n    enabled: off\n'
        'plugins:\n  entries:\n    personal_aios:\n      allow_tool_override: true\n'
        'delegation:\n  max_spawn_depth: 2\n')
    token = set_hermes_home_override(tmp_path)
    manager = PluginManager()
    manager._discovered = True
    monkeypatch.setattr(plugins, '_plugin_manager', manager)
    monkeypatch.setattr(plugins, '_plugin_managers_by_home', {tmp_path.resolve(): manager})
    monkeypatch.setitem(sys.modules, 'yimi_gateway', yimi_gateway)

    public_contexts = []
    schedule_contexts = []
    reminders_changed = []
    owner = {
        'principal_id': 'fixture-owner',
        'device_id': 'fixture-device',
        'allow_owner_mutation': True,
        'allow_reasoning_create': True,
    }

    def request(path, body=None, **kwargs):
        if path == '/internal/hermes/gateway/default/tool-context':
            assert set(body) == {'session_id', 'task_id', 'turn_id', 'tool_call_id', 'api_request_id'}
            context = {
                'run_id': 'admitted-fixture-run',
                'session_id': 'logical-owner-session',
                'tool_call_id': body['tool_call_id'],
            }
            public_contexts.append((dict(body), context))
            return {'context': context, 'scope': 'owner', 'grant_toolsets': [], 'is_child': True}
        if path == '/internal/hermes/schedule-context':
            assert body == {'context': public_contexts[-1][1]}
            schedule_contexts.append(dict(body))
            return dict(owner)
        if path == '/internal/hermes/reminders-changed':
            reminders_changed.append(dict(body))
            return {'status': 'synced'}
        raise AssertionError(f'unexpected provider request: {path}')

    provider = personal_aios.PersonalAIOSProvider()
    provider._request = request
    context = PluginContext(PluginManifest(name='personal_aios', source='user'), manager)
    parent = child = None
    try:
        cron.register(context, provider)
        parent = AIAgent(api_key='synthetic', base_url='http://127.0.0.1:9/v1', provider='custom',
            api_mode='chat_completions', model='fixture', session_id='owner-parent-session', platform='api_server',
            quiet_mode=True, skip_context_files=True, skip_memory=True, save_trajectories=False,
            enabled_toolsets=['delegation', 'cronjob', 'paios_schedule'])
        assert 'cronjob_manage' in parent.valid_tool_names
        assert 'paios_schedule' in parent.valid_tool_names
        child = _build_child_agent(task_index=0, goal='Read and create an owner schedule', context=None,
            toolsets=None, model=None, max_iterations=4, task_count=1, parent_agent=parent)

        assert child.session_id
        assert 'paios_schedule' in child.valid_tool_names
        assert 'cronjob_manage' not in child.valid_tool_names
        assert 'cronjob' in child.disabled_toolsets

        middleware = yimi_gateway.Gateway({
            'internal_base_url': 'http://127.0.0.1:1',
            'internal_key_file': str(tmp_path / 'unused-fixture-key'),
            'capability_tools': [],
        })
        model_args = []

        def invoke(args, call_id):
            ids = {
                'session_id': child.session_id,
                'task_id': 'native-child-task',
                'turn_id': 'native-child-turn',
                'tool_call_id': call_id,
                'api_request_id': 'attempt-' + call_id,
            }
            child._current_turn_id = ids['turn_id']
            child._current_api_request_id = ids['api_request_id']
            model_args.append(dict(args))
            return middleware.execution(args, lambda actual: child._invoke_tool(
                'paios_schedule', actual, ids['task_id'], ids['tool_call_id']), **ids)

        created_args = {
            'action': 'create',
            'schedule': 'in 1h',
            'name': 'Synthetic child schedule',
            'prompt': 'Review the saved fixture schedule.',
            'paused': True,
            'paused_reason': 'Registration fixture does not run scheduled jobs.',
        }
        created = json.loads(invoke(created_args, 'create-tool-call'))
        assert created['success'], created
        saved = get_job(created['job_id'])
        assert saved is not None
        assert saved['name'] == created_args['name']
        assert saved['prompt'] == created_args['prompt']
        assert saved['enabled'] is False and saved['state'] == 'paused'
        assert cron.job_owner(saved) == {
            'principal_id': owner['principal_id'],
            'device_id': owner['device_id'],
        }

        listed = json.loads(invoke({'action': 'list'}, 'list-tool-call'))
        assert listed['success'], listed
        assert listed['count'] == 1
        assert [row['job_id'] for row in listed['jobs']] == [created['job_id']]
        assert [job['id'] for job in list_jobs(include_disabled=True)] == [created['job_id']]

        assert len(public_contexts) == len(schedule_contexts) == 2
        assert [body['context'] for body in schedule_contexts] == [ctx for _, ctx in public_contexts]
        assert [body['tool_call_id'] for body, _ in public_contexts] == [
            'create-tool-call', 'list-tool-call']
        assert all(body['session_id'] == child.session_id
                   and body['task_id'] == 'native-child-task'
                   and body['turn_id'] == 'native-child-turn'
                   and body['api_request_id'] == 'attempt-' + body['tool_call_id']
                   for body, _ in public_contexts)
        assert all('principal_id' not in args and 'device_id' not in args for args in model_args)
        assert reminders_changed == [{'principal_id': owner['principal_id']}]
    finally:
        if child is not None:
            child.close()
        if parent is not None:
            parent.close()
        manager.unload()
        reset_hermes_home_override(token)
