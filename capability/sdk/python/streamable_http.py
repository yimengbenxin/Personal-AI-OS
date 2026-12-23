"""Streamable-HTTP MCP transport with bounded timeouts and receipt v1 error classification.
Inputs: url, headers, operation, arguments, timeouts; or BaseException / tool result dict.
Outputs: ListToolsResult / CallToolResult / None; or capability receipt v1 dict.
Errors: TimeoutError, HTTPStatusError, MCPError, and McpToolResultError propagate to classify_mcp_error."""
from __future__ import annotations

import asyncio
import json
from datetime import timedelta
from importlib.metadata import version
from typing import Any

from capability.sdk.python.yimi_receipt import receipt

DEFAULT_TOTAL_TIMEOUT_S, DEFAULT_READ_TIMEOUT_S, DEFAULT_CONNECT_TIMEOUT_S = 45.0, 30.0, 15.0
_VERIFY_TOKENS = ("-32002", "设备验证", "安全验证", "账号验证", "verification required")
_AUTH_TOKENS = (
    "invalid_user_key", "userkey_plat_nomatch", "invalid_user_scode", "unauthorized", "unauthenticated",
    "invalid token", "invalid_token", "token expired", "token_expired", "token invalid", "expired token",
    "invalid api key", "access denied", "http 401", "http 403", "鉴权", "未授权", "未登录", "重新登录",
    "登录过期", "登录已过期", "token已过期", "凭证无效", "凭证过期", "密钥无效", "密钥过期", "密钥已过期",
    "身份验证", "认证失败", "未认证",
)


class McpToolResultError(RuntimeError):
    def __init__(self, result_dict: dict[str, Any]):
        super().__init__("MCP tool returned isError=True")
        self.result_dict = result_dict


def _redact(text: str, redact: tuple[str, ...]) -> str:
    for secret in sorted({item for item in redact if item}, key=len, reverse=True):
        text = text.replace(secret, "[REDACTED]")
    return text


def _auth_reason(text: str, code: int | None = None) -> str | None:
    lowered = text.lower()
    if code == -32002 or any(token in lowered for token in _VERIFY_TOKENS):
        return "AUTH_VERIFICATION_REQUIRED"
    return "CREDENTIAL_EXPIRED" if any(token in lowered for token in _AUTH_TOKENS) else None


def _iter_exceptions(error: BaseException) -> list[BaseException]:
    found, seen = [], set()
    def walk(current: BaseException | None) -> None:
        if current is None or id(current) in seen:
            return
        seen.add(id(current))
        if isinstance(current, BaseExceptionGroup):
            for child in current.exceptions:
                walk(child)
        else:
            found.append(current)
        walk(current.__cause__)
        walk(current.__context__)
    walk(error)
    return found


async def call_streamable_http_mcp(url: str, headers: dict[str, str], operation: str,
        arguments: dict[str, Any], *, total_timeout_s: float = DEFAULT_TOTAL_TIMEOUT_S,
        read_timeout_s: float = DEFAULT_READ_TIMEOUT_S, list_before_call: bool = False) -> Any:
    from mcp import ClientSession
    from mcp.client.streamable_http import (
        create_mcp_http_client,
        streamable_http_client,
    )

    async def _check_http_status(response: Any) -> None:
        if response.status_code in (401, 403):
            if b"-32002" not in await response.aread():
                response.raise_for_status()
        elif response.status_code >= 500 and not response.headers.get("content-type", "").lower().startswith("application/json"):
            await response.aread()
            response.raise_for_status()

    read_timeout: Any = (float(read_timeout_s) if int(version("mcp").split(".")[0]) >= 2
                         else timedelta(seconds=read_timeout_s))
    async with asyncio.timeout(total_timeout_s), create_mcp_http_client(headers=headers) as client:
        client.follow_redirects = False
        client.timeout = type(client.timeout)(DEFAULT_CONNECT_TIMEOUT_S, read=read_timeout_s)
        client.event_hooks.setdefault("response", []).append(_check_http_status)
        async with streamable_http_client(url, http_client=client) as streams, ClientSession(*streams[:2], read_timeout_seconds=read_timeout) as session:
            await session.initialize()
            if operation == "describe":
                return await session.list_tools()
            if list_before_call and operation not in {item.name for item in (await session.list_tools()).tools}:
                return None
            return await session.call_tool(operation, arguments)


def classify_business_error(payload: Any, *, auth_detail: str, service_prefix: str,
        detail_text: str | None = None, failure_reason: str | None = None,
        redact: tuple[str, ...] = (), values=(), unknowns=()) -> dict[str, Any]:
    structured = json.dumps(payload, ensure_ascii=False) if payload is not None else ""
    probe = f"{detail_text}\n{structured}" if detail_text else structured
    code = payload.get("code") if isinstance(payload, dict) and type(payload.get("code")) is int else None
    if reason := _auth_reason(probe, code):
        return receipt("waiting", status={"reason_code": reason}, values=values, unknowns=unknowns,
                       next={"waiting_on": "owner", "waiting_detail": auth_detail})
    redacted = _redact(structured if detail_text is None else detail_text, redact)
    content = [{"key": f"{service_prefix.lower()}:error", "text": redacted[:300], "provenance": "observed"}] if redacted else []
    return receipt("failed", status={"reason_code": failure_reason or f"{service_prefix}_REQUEST_FAILED"},
                   values=values, unknowns=unknowns, content=content)


def classify_tool_error(result_dict: dict[str, Any], *, auth_detail: str, service_prefix: str,
        redact: tuple[str, ...] = (), values=(), unknowns=()) -> dict[str, Any]:
    parts = [item["text"].strip() for item in result_dict.get("content") or ()
             if isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip()]
    structured = result_dict.get("structuredContent")
    if structured is not None:
        structured_text = json.dumps(structured, ensure_ascii=False)
        if structured_text not in parts:
            parts.append(structured_text)
    return classify_business_error(structured, auth_detail=auth_detail, service_prefix=service_prefix,
        detail_text="\n".join(parts), redact=redact, values=values, unknowns=unknowns)


def classify_mcp_error(error: BaseException, *, auth_detail: str, service_prefix: str,
        redact: tuple[str, ...] = (), transport_state: str = "unknown",
        transport_reason: str | None = None, retry: str = "after_check",
        values=(), unknowns=(), transport_unknowns=()) -> dict[str, Any]:
    items = _iter_exceptions(error)
    for item in items:
        if isinstance(item, McpToolResultError):
            return classify_tool_error(item.result_dict, auth_detail=auth_detail,
                service_prefix=service_prefix, redact=redact, values=values, unknowns=unknowns)
    for item in items:
        if getattr(getattr(item, "response", None), "status_code", None) in (401, 403):
            return receipt("waiting", status={"reason_code": "CREDENTIAL_EXPIRED"},
                values=values, unknowns=unknowns, next={"waiting_on": "owner", "waiting_detail": auth_detail})
    if not any(isinstance(item, TimeoutError) or getattr(getattr(item, "error", None), "code", None) == -32001 for item in items):
        for item in items:
            err_data = getattr(item, "error", None)
            code = getattr(err_data, "code", None)
            if isinstance(code, int):
                msg = str(getattr(err_data, "message", "") or item)
                if reason := _auth_reason(msg, code):
                    return receipt("waiting", status={"reason_code": reason}, values=values,
                        unknowns=unknowns, next={"waiting_on": "owner", "waiting_detail": auth_detail})
                redacted = _redact(msg.strip(), redact)
                content = [{"key": f"{service_prefix.lower()}:error", "text": redacted[:300], "provenance": "observed"}] if redacted else []
                return receipt("failed", status={"reason_code": f"{service_prefix}_REQUEST_FAILED"},
                    values=values, unknowns=unknowns, content=content)
    return receipt(transport_state, status={"reason_code": transport_reason or f"{service_prefix}_TRANSPORT_UNKNOWN"},
                   values=values, unknowns=[*unknowns, *transport_unknowns],
                   next={"retry": "forbidden" if transport_state == "failed" else retry})
