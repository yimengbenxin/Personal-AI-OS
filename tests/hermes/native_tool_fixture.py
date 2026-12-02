"""Bind captured product tools through the documented native execution middleware."""
from types import SimpleNamespace


PUBLIC_IDS = {'session_id': 'cron-native-session', 'task_id': 'cron-native-task',
              'turn_id': 'cron-native-turn', 'tool_call_id': 'cron-native-call',
              'api_request_id': 'cron-native-attempt'}


def register_cron(ctx, provider):
    from personal_aios import cron
    from integrations.hermes.yimi_gateway import register

    callbacks = {}
    register(SimpleNamespace(get_config=lambda key: None,
        register_hook=lambda *args, **kwargs: None,
        register_middleware=lambda name, callback: callbacks.update({name: callback})))

    def gateway_request(operation, body):
        assert operation == 'tool-context' and set(body) == set(PUBLIC_IDS)
        assert all(isinstance(body[key], str) and body[key] for key in PUBLIC_IDS)
        return {'context': {'run_id': 'cron-fixture-run', 'session_id': body['session_id'],
                            'tool_call_id': body['tool_call_id']},
                'scope': 'owner', 'grant_toolsets': [], 'is_child': False}

    provider._gateway_request = gateway_request
    capture = ctx.register_tool

    def register_tool(name, toolset, schema, handler, **metadata):
        def invoke(args, **fields):
            identities = {**PUBLIC_IDS, **{key: fields[key] for key in PUBLIC_IDS if key in fields}}
            return callbacks['tool_execution'](args, lambda current: handler(current, **fields), **identities)
        return capture(name, toolset, schema, invoke, **metadata)

    ctx.register_tool = register_tool
    try:
        cron.register(ctx, provider)
    finally:
        ctx.register_tool = capture
