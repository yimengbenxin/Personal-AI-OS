"""Bind owner Mac MCP operations to the current native owner run."""


def register(ctx, provider=None):
    import os
    phone = {'phone_task', 'phone_status', 'phone_start', 'phone_control_link'}
    packaged = 'mcp__owner_mac__computer_use' in getattr(provider, 'capability_tools', ())
    def bind(tool_name, args, session_id='', **kwargs):
        if packaged and tool_name == 'computer_use':
            return {'action': 'block', 'message': 'Use the enabled owner Mac capability package.'}
        if tool_name in getattr(provider, 'capability_tools', ()):
            return None
        if tool_name not in {'mcp__owner_mac__exec', 'mcp__owner_mac__read', 'mcp__owner_mac__write',
                             'mcp__owner_mac__fetch', 'mcp__owner_mac__put', 'mcp__owner_mac__computer_use', 'computer_use'} and not (
                os.environ.get('PAIOS_PHONE_PROVIDER') == 'mac-android' and tool_name.removeprefix('mcp__phone__') in phone):
            return None
        try:
            from .call_context import tool_context
            context = tool_context(provider, {'session_id': session_id, **kwargs})['context']
            return {'action': 'modify', 'args': {**args, 'context': context}}
        except Exception as error:
            # Native hook failures otherwise continue dispatch with untrusted arguments.
            return {"action": "block", "message": "OWNER_MAC_CONTEXT_FAILED:" + type(error).__name__}

    ctx.register_hook('pre_tool_call', bind)
    if provider is not None and provider.owner_mac_enabled and not packaged:
        from .owner_mac_computer import register as register_computer
        register_computer(ctx, provider)
