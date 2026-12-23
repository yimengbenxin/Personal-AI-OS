"""Unit tests for Streamable-HTTP MCP bounded timeouts, auth classification, and secret redaction."""
import asyncio
import importlib
from importlib.metadata import version
import json
from pathlib import Path

import jsonschema
import pytest

from capability.sdk.python.streamable_http import (
    McpToolResultError,
    call_streamable_http_mcp,
    classify_business_error,
    classify_mcp_error,
    classify_tool_error,
)
from capability.sdk.python.yimi_receipt import unknown_fact, value

httpx = importlib.import_module("httpx2" if int(version("mcp").split(".")[0]) >= 2 else "httpx")
mcp_exc = importlib.import_module("mcp.shared.exceptions")
McpErrorClass = getattr(mcp_exc, "MCPError", None) or getattr(mcp_exc, "McpError")
SCHEMA = json.loads((Path(__file__).parents[2] / "contracts/receipt.v1.schema.json").read_text())


def _make_mcp_error(code: int, message: str):
    try:
        return McpErrorClass(code, message)
    except TypeError:
        from mcp.types import ErrorData
        return McpErrorClass(ErrorData(code=code, message=message))


def test_sse_keepalive_hang_is_interrupted_by_total_timeout(monkeypatch):
    class HangingStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            while True:
                yield b": ping\n\n"
                await asyncio.sleep(0.05)

    def respond(request):
        if request.method in ("GET", "DELETE"):
            return httpx.Response(405 if request.method == "GET" else 204)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=HangingStream())

    client_cls = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda **kw: client_cls(transport=httpx.MockTransport(respond), **kw))
    for total_s, read_s in ((0.12, 5.0), (5.0, 0.12)):
        with pytest.raises(BaseException) as caught:
            asyncio.run(call_streamable_http_mcp("https://mcp.example.com/mcp", {}, "ping_tool", {},
                                                 total_timeout_s=total_s, read_timeout_s=read_s))
        result = classify_mcp_error(caught.value, auth_detail="请重新登录。", service_prefix="DEMO",
                                    transport_unknowns=(unknown_fact("result", "连接超时。"),))
        assert result["status"] == {"state": "unknown", "reason_code": "DEMO_TRANSPORT_UNKNOWN"}
        assert result["next"] == {"retry": "after_check", "waiting_on": "none"}
        jsonschema.validate(result, SCHEMA)


@pytest.mark.parametrize("status_code", [401, 403])
def test_http_401_403_inside_streamable_http_maps_to_waiting_on_owner(monkeypatch, status_code):
    def respond(request):
        return httpx.Response(status_code, text="Unauthorized token tok-secret")

    client_cls = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda **kw: client_cls(transport=httpx.MockTransport(respond), **kw))
    with pytest.raises(BaseException) as caught:
        asyncio.run(call_streamable_http_mcp("https://mcp.example.com/mcp",
                                             {"Authorization": "Bearer tok-secret"}, "demo", {}))
    result = classify_mcp_error(caught.value, auth_detail="请续期 Token。", service_prefix="DEMO",
                                redact=("tok-secret",))
    assert result["status"] == {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"}
    assert result["next"]["waiting_on"] == "owner"
    assert result["next"]["waiting_detail"] == "请续期 Token。"
    assert "tok-secret" not in json.dumps(result)
    jsonschema.validate(result, SCHEMA)


def test_jsonrpc_32002_and_deterministic_errors_unwrap_exception_groups():
    verify_err = ExceptionGroup("task group", [_make_mcp_error(-32002, "需要设备验证 key-1")])
    waiting = classify_mcp_error(verify_err, auth_detail="请完成验证。", service_prefix="DEMO",
                                 redact=("key-1",))
    assert waiting["status"] == {"state": "waiting", "reason_code": "AUTH_VERIFICATION_REQUIRED"}
    assert waiting["next"]["waiting_on"] == "owner"
    jsonschema.validate(waiting, SCHEMA)

    param_err = ExceptionGroup("task group", [_make_mcp_error(-32602, "Invalid storeCode with key-1")])
    failed = classify_mcp_error(param_err, auth_detail="请完成验证。", service_prefix="DEMO",
                                redact=("key-1",))
    assert failed["status"] == {"state": "failed", "reason_code": "DEMO_REQUEST_FAILED"}
    assert failed["content"] == [{"key": "demo:error", "text": "Invalid storeCode with [REDACTED]",
                                  "provenance": "observed"}]
    jsonschema.validate(failed, SCHEMA)


def test_tool_result_is_error_classifies_auth_vs_service_failure_and_preserves_facts():
    facts = [value("token_expires_at", "2099-01-01T00:00:00+00:00", "date-time",
                   "peer", "demo:console", "2026-12-20T00:00:00Z")]
    auth_body = {"isError": True, "content": [{"type": "text", "text": "INVALID_USER_KEY key-1"}]}
    auth_receipt = classify_tool_error(auth_body, auth_detail="请更换 Key。", service_prefix="AMAP",
                                       redact=("key-1",), values=facts)
    assert auth_receipt["status"] == {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"}
    assert auth_receipt["next"]["waiting_on"] == "owner"
    assert auth_receipt["values"] == facts
    jsonschema.validate(auth_receipt, SCHEMA)

    biz_err = McpToolResultError({"isError": True, "content": [{"type": "text", "text": "门店参数错误 key-1"}]})
    biz_receipt = classify_mcp_error(biz_err, auth_detail="请更换 Key。", service_prefix="MCD",
                                     redact=("key-1",))
    assert biz_receipt["status"] == {"state": "failed", "reason_code": "MCD_REQUEST_FAILED"}
    assert "[REDACTED]" in biz_receipt["content"][0]["text"]
    assert "key-1" not in json.dumps(biz_receipt)
    jsonschema.validate(biz_receipt, SCHEMA)

    # Generic textual error alongside a structured auth failure must still classify as auth waiting.
    mixed = {"isError": True, "content": [{"type": "text", "text": "Request failed"}],
             "structuredContent": {"info": "INVALID_USER_KEY", "key": "key-1"}}
    mixed_receipt = classify_tool_error(mixed, auth_detail="请更换 Key。", service_prefix="AMAP",
                                        redact=("key-1",))
    assert mixed_receipt["status"] == {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"}
    assert "key-1" not in json.dumps(mixed_receipt)
    jsonschema.validate(mixed_receipt, SCHEMA)

    # Structured business failures also classify auth errors and redact secrets.
    biz_auth = classify_business_error({"status": "0", "info": "INVALID_USER_KEY"},
                                       auth_detail="请更换 Key。", service_prefix="AMAP",
                                       failure_reason="AMAP_OFFICIAL_SERVICE_FAILED", redact=("key-1",))
    assert biz_auth["status"] == {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"}
    biz_plain = classify_business_error({"status": "0", "info": "bad key key-1"},
                                        auth_detail="请更换 Key。", service_prefix="AMAP",
                                        failure_reason="AMAP_OFFICIAL_SERVICE_FAILED", redact=("key-1",))
    assert biz_plain["status"] == {"state": "failed", "reason_code": "AMAP_OFFICIAL_SERVICE_FAILED"}
    assert "key-1" not in json.dumps(biz_plain) and "[REDACTED]" in biz_plain["content"][0]["text"]
    jsonschema.validate(biz_auth, SCHEMA)
    jsonschema.validate(biz_plain, SCHEMA)
