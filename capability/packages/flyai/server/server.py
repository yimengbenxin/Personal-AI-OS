"""Official FlyAI CLI, read-only; never invokes order creation or payment."""
import asyncio
import json
from pathlib import Path
import subprocess
from urllib.parse import urlsplit

from capability.sdk.python.yimi_receipt import receipt, unknown_fact

CLI = Path(__file__).resolve().parents[1] / "node_modules/.bin/flyai"
OPTIONS = {
    "search-flight": ("origin destination dep_date dep_date_start dep_date_end back_date "
        "journey_type seat_class_name transport_no transfer_city max_price sort_type "
        "dep_hour_start dep_hour_end arr_hour_start arr_hour_end total_duration_hour").split(),
    "search-train": ("origin destination dep_date dep_date_start dep_date_end back_date "
        "journey_type seat_class_name transport_no transfer_city max_price sort_type "
        "dep_hour_start dep_hour_end arr_hour_start arr_hour_end total_duration_hour").split(),
    "search-hotel": ("dest_name key_words poi_name hotel_types sort check_in_date "
        "check_out_date hotel_stars hotel_bed_types max_price").split(),
    "search-poi": "city_name poi_level keyword category".split(),
    "keyword-search": ["query"],
}
REQUIRED = {"search-flight": ("origin",), "search-train": ("origin",),
            "search-hotel": ("dest_name",), "search-poi": ("city_name",),
            "keyword-search": ("query",)}
OFFICIAL_LINK_HOSTS = ("feizhu.com", "fliggy.com", "taobao.com",
                       "alitrip.com", "m.tb.cn")


def query(operation, arguments):
    if operation not in OPTIONS:
        return receipt("failed", status={"reason_code": "FLYAI_OPERATION_NOT_ALLOWED"})
    if (not isinstance(arguments, dict) or set(arguments) - set(OPTIONS[operation]) or
        any(not isinstance(value, (str, int, float)) or isinstance(value, bool)
            for value in arguments.values()) or
        any(not str(arguments.get(key, "")).strip() for key in REQUIRED[operation])):
        return receipt("failed", status={"reason_code": "FLYAI_ARGUMENTS_INVALID"})
    if not CLI.is_file():
        return receipt("failed", status={"reason_code": "FLYAI_CLI_NOT_INSTALLED"})
    args = [str(CLI), operation]
    for key, value in arguments.items():
        args.extend(("--" + key.replace("_", "-"), str(value)))
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return receipt("failed", status={"reason_code": "FLYAI_TRANSPORT_FAILED"})
    if result.returncode:
        return receipt("failed", status={"reason_code": "FLYAI_OFFICIAL_SERVICE_FAILED"})
    try:
        response = json.loads(result.stdout)
    except json.JSONDecodeError:
        return receipt("failed", status={"reason_code": "FLYAI_RESPONSE_UNRECOGNIZED"})
    if not isinstance(response, dict) or response.get("status") != 0 or not isinstance(response.get("data"), dict):
        return receipt("failed", status={"reason_code": "FLYAI_OFFICIAL_SERVICE_FAILED"},
                       unknowns=[unknown_fact("offers", "飞猪官方没有返回可核实的报价。")])
    items = response["data"].get("itemList", [])
    links, clean = [], []
    for index, item in enumerate(items if isinstance(items, list) else []):
        if not isinstance(item, dict):
            clean.append(item)
            continue
        url = item.get("jumpUrl") or item.get("detailUrl")
        if not isinstance(url, str):
            clean.append(item)
            continue
        parsed = urlsplit(url)
        official = parsed.scheme == "https" and parsed.hostname and any(
            parsed.hostname == host or parsed.hostname.endswith("." + host)
            for host in OFFICIAL_LINK_HOSTS)
        if official:
            links.append({"index": index, "url": url})
        else:
            item = {key: value for key, value in item.items()
                    if key not in ("jumpUrl", "detailUrl")}
        clean.append(item)
    observed = {**response, "data": {**response["data"], "itemList": clean}} if isinstance(items, list) else response
    content = [{"key": "flyai:" + operation,
                "text": json.dumps(observed, ensure_ascii=False), "provenance": "observed"}]
    if links:
        content.append({"key": "飞猪官方预订入口（主人自行核对付款）",
                        "text": json.dumps(links, ensure_ascii=False), "provenance": "observed"})
    return receipt("succeeded", content=content)


def register(host, invoke=query):
    host.add("flyai_search", invoke, {"type": "object", "required": ["operation", "arguments"],
        "properties": {"operation": {"type": "string", "enum": list(OPTIONS)},
                       "arguments": {"type": "object"}},
        "additionalProperties": False},
        "只读调用飞猪官方 FlyAI 1.0.16 查机票、酒店、火车票和景点。官方预订链接仅交给主人，绝不下单付款。")


async def run(invoke=query):
    from capability.hosts.python import Host
    from mcp.server.stdio import stdio_server
    host = Host()
    register(host, invoke)
    server = host.server("flyai")
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(run())
