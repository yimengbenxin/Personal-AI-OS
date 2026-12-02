"""Publish producer-authored receipt v1 with the actual public native call identity."""


def publish_receipt(provider, source, receipt, call=None):
    from integrations.hermes.capability_entry import HermesCapabilityEntry
    return HermesCapabilityEntry(provider).report(source, receipt, call)
