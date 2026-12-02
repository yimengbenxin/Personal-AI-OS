"""Synthetic staging-only AMap responses, never used by the production server."""
import asyncio

from capability.packages.amap.server.server import READ_TOOLS, run
from capability.sdk.python.yimi_receipt import receipt


def query(operation, arguments):
    if operation not in (*READ_TOOLS, "describe"):
        return receipt("failed", status={"reason_code": "AMAP_OPERATION_NOT_ALLOWED"})
    if operation == "maps_weather" and not arguments.get("city"):
        return receipt("failed", status={"reason_code": "AMAP_ARGUMENTS_INVALID"})
    return receipt("succeeded", content=[{
        "key": "amap:" + operation, "text": '{"fixture":true,"points":[]}',
        "provenance": "observed"}])


def personal_map(arguments, owner_requested=False):
    if not arguments:
        return receipt("failed", status={"reason_code": "AMAP_ARGUMENTS_INVALID"})
    return receipt("succeeded", content=[{
        "key": "amap:personal_map", "text": '{"fixture":true}',
        "provenance": "observed"}])


if __name__ == "__main__":
    asyncio.run(run(query, personal_map))
