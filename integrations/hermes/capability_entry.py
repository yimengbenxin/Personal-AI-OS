# role: adapter
# responsibility: Hermes binding for the neutral capability entry; existing owners retain authority.
# invariants: PUBLIC_IDS identity keys, lazy scoped yimi_call_context lookup, and gateway paths stay unchanged.
# forbidden: Local policy decisions, caching authority, or binding stale ContextVar across scoped reloads.
# entry_usage: Instantiate HermesCapabilityEntry(provider) and call identity(), context(), or report().
from capability.sdk.python.entry import CapabilityEntry

PUBLIC_IDS = ('session_id', 'task_id', 'turn_id', 'tool_call_id', 'api_request_id')


class HermesCapabilityEntry(CapabilityEntry):
    def __init__(self, provider):
        self.provider = provider

    def identity(self, call=None):
        return self.context(call)['context']

    def _transport_call(self, call=None):
        from integrations.hermes.yimi_call_context import current_call
        return current_call(call)

    def context(self, call=None):
        if call is None or not all(call.get(key) for key in PUBLIC_IDS):
            call = self._transport_call(call)
        return self.provider._gateway_request('tool-context', {key: call.get(key) for key in PUBLIC_IDS})

    def report(self, source, receipt, call=None):
        return self.provider._gateway_request('source-receipt', {**self._transport_call(call), 'source': source, 'receipt': receipt})
