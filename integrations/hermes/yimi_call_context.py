# role: adapter
# responsibility: Share native call identity via ContextVar across scoped Hermes plugin loads.
# invariants: _ids tuple and native_tool_context_required error semantics remain stable.
# forbidden: Fabricating missing call ids or exposing inactive parent frames as active.
# entry_usage: Call current_call(fields, completed=False) inside a gateway execution frame.
from contextvars import ContextVar

_call = ContextVar('yimi_gateway_call', default=None)
_ids = ('task_id', 'session_id', 'tool_call_id', 'turn_id', 'api_request_id')


def current_call(fields=None, *, completed=False):
    if fields is not None and all(fields.get(key) for key in _ids[:-1]):
        return {key: fields.get(key, '') for key in _ids}
    value = _call.get()
    while value and not completed and not value.get('_active', True):
        value = value.get('_parent')
    if value is None or (fields is not None and ('_parent' not in value or fields.get('task_id') != value['task_id'] or any(fields.get(key) and fields[key] != value[key] for key in _ids))):
        raise RuntimeError('native_tool_context_required')
    return {key: value[key] for key in _ids}
