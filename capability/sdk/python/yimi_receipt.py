# AI_NATIVE_SPEC
# role: infra
# responsibility: Provide Python authoring helpers for constructing capability receipt v1 payloads and MCP CallToolResult envelopes.
# invariants: Produces schema-conformant receipt v1 dicts with default retry/waiting_on rules while leaving claim qualification to platform admission.
# forbidden: Do not self-attest platform admission authority or emit receipts missing required v1 top-level keys.
# entry_usage: Imported by capability/hosts/python.py, capability/sdk/python/streamable_http.py, Python capability packages, and release checks.
"""Author helpers; platform admission, rather than the helper, qualifies claims."""
from __future__ import annotations

from copy import deepcopy
import json
import os
from pathlib import Path
import re
from typing import Any


def receipt(state: str, *, status=None, effects=(), values=(), content=(),
            unknowns=(), next=None, job=None) -> dict[str, Any]:
    body = {
        "receipt": 1, "status": {**(status or {}), "state": state},
        "effects": list(effects), "values": list(values),
        "content": list(content), "unknowns": list(unknowns),
        "next": {"retry": "after_check" if state == "unknown" else "forbidden",
                 "waiting_on": "none", **(next or {})},
    }
    if job is not None:
        body["job"] = dict(job)
    return body


def succeeded(**fields):
    return receipt("succeeded", **fields)


def partial(**fields):
    return receipt("partial", **fields)


def failed(**fields):
    return receipt("failed", **fields)


def unknown(**fields):
    return receipt("unknown", **fields)


def running(**fields):
    return receipt("running", **fields)


def accepted(**fields):
    return receipt("accepted", **fields)


def waiting(**fields):
    return receipt("waiting", **fields)


def cancelled(**fields):
    return receipt("cancelled", **fields)


def rejected(**fields):
    """Platform only; package-written rejected receipts fail platform admission."""
    return receipt("rejected", **fields)


def effect(kind: str, target: str, action: str, verification: str,
           evidence: str, ref: str | None = None) -> dict[str, Any]:
    return dict(kind=kind, target=target, action=action, verification=verification,
                evidence=evidence, ref=ref)


def value(key: str, value, unit: str, provenance: str, source: str,
          as_of: str) -> dict[str, Any]:
    return dict(key=key, value=value, unit=unit, provenance=provenance,
                source=source, as_of=as_of)


def unknown_fact(about: str, why: str) -> dict[str, str]:
    return dict(about=about, why=why)


def to_mcp_result(body: dict[str, Any], summary: str | None = None) -> dict[str, Any]:
    if summary is None:
        parts = [body["status"]["state"]]
        if body["status"].get("reason_code"):
            parts.append(body["status"]["reason_code"])
        if progress := body["status"].get("progress"):
            parts.append(f'{progress["done"]}/{progress["total"]} {progress["unit"]}')
        summary = " ".join(parts)
    manifests = ([Path('/package/plugin.json')] if Path('/package/plugin.json').is_file()
                 else (Path(__file__).resolve().parents[2] / 'packages').glob('*/plugin.json'))
    secrets = []
    for manifest in manifests:
        declarations = json.loads(manifest.read_text())['extensions']['ai.yimi.capability']['secrets']
        for entry in declarations:
            injected = os.environ.get(entry['name'], '')
            if injected.startswith('/') and Path(injected).is_file():
                injected = Path(injected).read_text().strip()
            if injected:
                secrets.append(injected)
    def mask(value):
        if isinstance(value, str):
            for secret in sorted(set(secrets), key=len, reverse=True):
                value = value.replace(secret, '[REDACTED]')
            return re.sub(r'\bsk-[A-Za-z0-9_-]{8,}\b', '[REDACTED]', value)
        if isinstance(value, list):
            return [mask(item) for item in value]
        if isinstance(value, dict):
            return {mask(key): mask(item) for key, item in value.items()}
        return value
    return mask({"content": [{"type": "text", "text": " ".join(summary.split())}],
                 "structuredContent": deepcopy(body)})
