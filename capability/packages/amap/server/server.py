"""Official AMap Streamable HTTP MCP, with a single receipt and effect authority."""
import asyncio
import json
import logging
import os
from pathlib import Path
from urllib.parse import quote

from capability.sdk.python.streamable_http import (
    McpToolResultError,
    call_streamable_http_mcp,
    classify_business_error,
    classify_mcp_error,
)
from capability.sdk.python.yimi_receipt import receipt

AUTH_DETAIL = "请在 https://console.amap.com/ 检查或更新高德 Web 服务 Key。"
READ_TOOLS = (
    "maps_geo", "maps_regeocode", "maps_ip_location", "maps_weather",
    "maps_bicycling", "maps_direction_bicycling", "maps_direction_walking",
    "maps_direction_driving", "maps_direction_transit_integrated",
    "maps_distance", "maps_text_search", "maps_around_search",
    "maps_search_detail", "maps_navi", "maps_navigation", "maps_taxi",
)
ENDPOINT = "https://mcp.amap.com/mcp?key="


async def remote(operation, arguments, key):
    # Official endpoint authenticates in the URL: prevent transport debug logs exposing the Key.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    logging.getLogger("mcp.client.streamable_http").setLevel(logging.CRITICAL)
    result = await call_streamable_http_mcp(
        ENDPOINT + quote(key, safe=""), {}, operation, arguments, list_before_call=True)
    if result is None:
        return None
    if operation == "describe":
        return {"tools": [item.model_dump(by_alias=True, exclude_none=True)
                          for item in result.tools
                          if item.name in READ_TOOLS or item.name == "personal_map"]}
    result = result.model_dump(by_alias=True, exclude_none=True)
    if result['isError']:
        raise McpToolResultError(result)
    if 'structuredContent' in result:
        return result['structuredContent']
    if not result['content'] or any(item['type'] != "text" for item in result['content']):
        return None
    content = [item['text'] for item in result['content']]
    if len(content) == 1:
        try:
            parsed = json.loads(content[0])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {"content": content}


def query(operation, arguments):
    if operation not in (*READ_TOOLS, "describe", "personal_map"):
        return receipt("failed", status={"reason_code": "AMAP_OPERATION_NOT_ALLOWED"})
    if (not isinstance(arguments, dict) or
            operation == "maps_weather" and not arguments.get("city") or
            operation == "personal_map" and not arguments):
        return receipt("failed", status={"reason_code": "AMAP_ARGUMENTS_INVALID"})
    keyfile = os.environ.get("AMAP_WEB_SERVICE_KEY", "")
    if not keyfile or not Path(keyfile).is_file():
        return receipt("failed", status={"reason_code": "AMAP_KEY_UNAVAILABLE"})
    try:
        key = Path(keyfile).read_text().strip()
    except OSError:
        return receipt("failed", status={"reason_code": "AMAP_KEY_UNAVAILABLE"})
    if not key:
        return receipt("failed", status={"reason_code": "AMAP_KEY_UNAVAILABLE"})
    redact = (key, quote(key, safe=""))
    try:
        response = asyncio.run(remote(operation, arguments, key))
    except Exception as error:
        return classify_mcp_error(error, auth_detail=AUTH_DETAIL, service_prefix="AMAP",
                                  redact=redact, transport_state="failed",
                                  transport_reason="AMAP_OFFICIAL_MCP_FAILED")
    if response is None:
        return receipt("failed", status={"reason_code": "AMAP_TOOL_UNAVAILABLE"})
    if not isinstance(response, dict):
        return receipt("failed", status={"reason_code": "AMAP_OFFICIAL_SERVICE_FAILED"})
    if str(response.get("status")) == "0":
        return classify_business_error(response, auth_detail=AUTH_DETAIL, service_prefix="AMAP",
                                       failure_reason="AMAP_OFFICIAL_SERVICE_FAILED", redact=redact)
    data = json.dumps(response, ensure_ascii=False).replace(key, "[REDACTED]")
    return receipt("succeeded", content=[{"key": "amap:" + operation,
                                          "text": data, "provenance": "observed"}])


def amap_query(operation, arguments):
    if operation == "personal_map":
        return receipt("failed", status={"reason_code": "AMAP_OPERATION_NOT_ALLOWED"})
    return query(operation, arguments)


def amap_personal_map(arguments):
    return query("personal_map", arguments)


def register(host, read=amap_query, map_tool=amap_personal_map):
    host.add("amap_query", read, {"type": "object", "required": ["operation", "arguments"],
        "properties": {"operation": {"type": "string", "enum": ["describe", *READ_TOOLS]},
                       "arguments": {"type": "object"}}, "additionalProperties": False},
        "查询官方当前工具说明和地点、天气、驾车、公交、步行、骑行路线及导航/打车唤端；绝不叫车。")
    host.add("amap_personal_map", map_tool, {"type": "object", "required": ["arguments"],
        "properties": {"arguments": {"type": "object"}},
        "additionalProperties": False},
        "经现有 owner_data 准入生成高德专属地图，返回官方真实唤端链接，绝不替主人支付。")


async def run(read=amap_query, map_tool=amap_personal_map):
    from capability.hosts.python import Host
    from mcp.server.stdio import stdio_server
    host = Host()
    register(host, read, map_tool)
    server = host.server("amap")
    async with stdio_server() as (read_stream, write):
        await server.run(read_stream, write, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(run())
