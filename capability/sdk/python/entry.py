# AI_NATIVE_SPEC
# role: infra
# responsibility: Define the host-supplied CapabilityEntry Protocol decoupling Python capability packages from concrete agent runtimes.
# invariants: Declares stable identity, context, and report protocol methods and re-exports MCP media content helpers.
# forbidden: Do not import concrete Hermes or gateway runtime modules into this SDK protocol boundary.
# entry_usage: Imported by Python capability packages for typed admission identity/context access and receipt v1 reporting.
"""Host-supplied capability entry; packages do not import a concrete agent runtime."""
from typing import Protocol

from .mcp_media import content


class CapabilityEntry(Protocol):
    def identity(self, call: dict | None = None) -> dict:
        """Return the authenticated platform execution identity from admission."""
        ...

    def context(self, call: dict | None = None) -> dict:
        """Resolve the identity through the platform admission authority."""
        ...

    def report(self, source: str, receipt: dict, call: dict | None = None) -> dict:
        """Publish receipt v1 through the existing receipt authority."""
        ...
