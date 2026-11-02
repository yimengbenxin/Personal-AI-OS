"""Transport public native-call identities to the platform admission authority."""
from uuid import uuid4


PUBLIC_IDS = ('session_id', 'task_id', 'turn_id', 'tool_call_id', 'api_request_id')


def tool_context(provider, call=None):
    if call is None or not all(call.get(key) for key in PUBLIC_IDS):
        from integrations.hermes.yimi_call_context import current_call
        call = current_call(call)
    return provider._gateway_request('tool-context', {key: call.get(key) for key in PUBLIC_IDS})


def dispatch_nested_tool(tool, args):
    from integrations.hermes.yimi_call_context import current_call
    from model_tools import handle_function_call
    call = current_call()
    return handle_function_call(tool, args,
        **{key: uuid4().hex if key == 'tool_call_id' else call[key] for key in PUBLIC_IDS})
