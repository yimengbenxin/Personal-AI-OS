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
