"""Publish producer-authored receipt v1 with the actual public native call identity."""


def publish_receipt(provider, source, receipt, call=None):
    from integrations.hermes.yimi_call_context import current_call
    public = current_call(call)
    return provider._gateway_request('source-receipt', {**public, 'source': source, 'receipt': receipt})
