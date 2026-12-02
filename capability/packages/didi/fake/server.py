"""Staging-only MCP results."""
import asyncio

from capability.packages.didi.server.server import OPERATIONS, register, run
from capability.sdk.python.yimi_receipt import receipt


def query(operation, arguments):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code':'DIDI_OPERATION_NOT_AVAILABLE'})
    if operation == 'prepare_ride':
        return receipt('waiting', status={'reason_code':'RIDE_INTEGRATION_PENDING'})
    return receipt('succeeded', content=[{'key':'didi:' + operation, 'text':'测试数据', 'provenance':'observed'}])


if __name__ == '__main__':
    asyncio.run(run(lambda host: register(host, query), 'didi'))
