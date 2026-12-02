"""Transport public native-call identities to the platform admission authority."""
from uuid import uuid4
from integrations.hermes.capability_entry import HermesCapabilityEntry, PUBLIC_IDS


def tool_context(provider, call=None):
    return HermesCapabilityEntry(provider).context(call)


def dispatch_nested_tool(tool, args):
    from integrations.hermes.yimi_call_context import current_call
    from model_tools import handle_function_call
    call = current_call()
    return handle_function_call(tool, args,
        **{key: uuid4().hex if key == 'tool_call_id' else call[key] for key in PUBLIC_IDS})
