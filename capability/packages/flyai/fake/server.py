"""Synthetic staging-only travel offers; no network or production imports of fake values."""
import asyncio

from capability.packages.flyai.server.server import OPTIONS, REQUIRED, run
from capability.sdk.python.yimi_receipt import receipt


def query(operation, arguments):
    if operation not in OPTIONS:
        return receipt("failed", status={"reason_code": "FLYAI_OPERATION_NOT_ALLOWED"})
    if not isinstance(arguments, dict) or set(arguments) - set(OPTIONS[operation]) or any(
            not str(arguments.get(key, "")).strip() for key in REQUIRED[operation]):
        return receipt("failed", status={"reason_code": "FLYAI_ARGUMENTS_INVALID"})
    return receipt("succeeded", content=[{
        "key": "flyai:" + operation, "text": '{"data":{"itemList":[]},"status":0,"fixture":true}',
        "provenance": "observed"}])


if __name__ == "__main__":
    asyncio.run(run(query))
