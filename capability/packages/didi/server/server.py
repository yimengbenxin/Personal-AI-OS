"""DiDi's official MCP queries and unreleased ride creation."""
import asyncio
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
from urllib.parse import urlencode

from capability.packages.mcd.server.server import official_call, run
from capability.sdk.python.yimi_receipt import effect, receipt, unknown_fact, value

OPERATIONS = ('describe', 'maps_textsearch', 'maps_regeocode', 'taxi_estimate',
              'taxi_generate_ride_app_link', 'taxi_query_order', 'taxi_get_driver_location', 'prepare_ride')

# DiDi authenticates in the URL; SDK and HTTP request logs would expose the key.
for name in ('httpx', 'httpx2', 'httpcore', 'httpcore2', 'httpcore.connection', 'httpcore.http11', 'httpcore.http2',
             'httpcore.proxy', 'httpcore.socks', 'mcp.client.streamable_http'):
    logging.getLogger(name).disabled = True


async def remote(operation, arguments, key):
    try:
        result = await official_call('https://mcp.didichuxing.com/mcp-servers?' + urlencode({'key':key}),
                                     {}, operation, arguments)
    except Exception:
        return None
    if operation == 'describe':
        return [tool.model_dump(by_alias=True, exclude_none=True) for tool in result.tools if tool.name in OPERATIONS]
    result = result.model_dump(by_alias=True, exclude_none=True)
    if result['isError']:
        return None
    if 'structuredContent' in result:
        return result['structuredContent']
    if len(result['content']) != 1 or result['content'][0]['type'] != 'text':
        return None
    try:
        return json.loads(result['content'][0]['text'])
    except json.JSONDecodeError:
        return None


def credential():
    path = os.environ.get('DIDI_MCP_KEY', '')
    try:
        return Path(path).read_text().strip() if path else ''
    except FileNotFoundError:
        return ''


def missing_credential():
    return receipt('waiting', status={'reason_code':'CREDENTIAL_NOT_CONFIGURED'},
        next={'waiting_on':'owner', 'waiting_detail':'请在 https://mcp.didichuxing.com/ 登录并激活个人 MCP Key。'})


def query(operation, arguments):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code':'DIDI_OPERATION_NOT_AVAILABLE'})
    key = credential()
    if not key:
        return missing_credential()
    if operation == 'prepare_ride':
        return receipt('waiting', status={'reason_code':'RIDE_INTEGRATION_PENDING'},
            next={'waiting_on':'external', 'waiting_detail':'滴滴直接建单尚未接通平台叫车授权及付款权威，尚未叫车。'})
    result = asyncio.run(remote(operation, arguments, key))
    if result is None:
        return receipt('unknown', status={'reason_code':'DIDI_RESPONSE_UNRECOGNIZED'},
                       unknowns=[unknown_fact('result', '滴滴服务未返回可识别的结果。')])
    now = datetime.now(timezone.utc).isoformat()
    values = []
    if operation == 'taxi_estimate' and isinstance(result, dict):
        if isinstance(result.get('traceId'), str):
            values.append(value('estimate_trace_id', result['traceId'], 'id', 'observed', 'didi:taxi_estimate.traceId', now))
        for index, item in enumerate(result.get('items') or []):
            if isinstance(item, dict) and isinstance(item.get('priceText'), str):
                values.append(value('estimate', item['priceText'], 'CNY_text', 'observed',
                                    f'didi:taxi_estimate.items[{index}].priceText', now))
    if operation == 'taxi_query_order' and isinstance(result, dict) and isinstance(result.get('map'), dict):
        for key_name, unit in (('eta','minute'), ('distanceKm','km')):
            item = result['map'].get(key_name)
            if isinstance(item, (str, int, float)) and not isinstance(item, bool):
                values.append(value(key_name, item, unit, 'observed', 'didi:taxi_query_order.map.' + key_name, now))
    if operation == 'taxi_get_driver_location' and isinstance(result, dict):
        for key_name in ('longitude', 'latitude'):
            item = result.get(key_name)
            if isinstance(item, (int, float)) and not isinstance(item, bool):
                values.append(value(key_name, item, 'degree', 'observed', 'didi:taxi_get_driver_location.' + key_name, now))
    return receipt('succeeded', values=values,
        content=[{'key':'didi:' + operation, 'text':json.dumps(result, ensure_ascii=False), 'provenance':'observed'}])


async def create_ride(frozen, key):
    """For future platform authorization; absent from the MCP catalog."""
    arguments = {'product_category':frozen['product_category'], 'estimate_trace_id':frozen['estimate_trace_id']}
    result = await remote('taxi_create_order', arguments, key)
    if not isinstance(result, dict) or not isinstance(result.get('orderId'), str):
        return receipt('unknown', status={'reason_code':'DIDI_ORDER_UNCONFIRMED'},
                       unknowns=[unknown_fact('order', '请先查询订单状态，切勿重复叫车。')])
    order_id = result['orderId']
    return receipt('succeeded', effects=[effect('physical', order_id, 'create_ride', 'service_ack',
                                                 'didi:taxi_create_order.orderId', order_id)],
                   content=[{'key':'didi:taxi_create_order', 'text':json.dumps(result, ensure_ascii=False), 'provenance':'observed'}])


def register(host, invoke=query):
    host.add('didi_query', invoke, {'type':'object', 'required':['operation','arguments'],
        'properties':{'operation':{'type':'string','enum':list(OPERATIONS)}, 'arguments':{'type':'object'}},
        'additionalProperties':False}, '用 describe 获取官方参数，再搜索地点、预估价格、生成滴滴 App 叫车入口及查询行程和司机；prepare_ride 返回接入状态。')


if __name__ == '__main__':
    asyncio.run(run(register, 'didi'))
