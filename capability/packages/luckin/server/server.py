"""Luckin's official MCP queries and unreleased order preparation."""
import asyncio
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path

from jsonschema import Draft202012Validator

from capability.packages.mcd.server.server import public_data, run
from capability.sdk.python.streamable_http import (
    McpToolResultError,
    call_streamable_http_mcp,
    classify_business_error,
    classify_mcp_error,
)
from capability.sdk.python.yimi_receipt import receipt, unknown_fact, value

AUTH_DETAIL = '请在 https://open.lkcoffee.com/mcp 登录并复制 Token。'
OPERATIONS = ('describe', 'queryShopList', 'searchProductForMcp', 'switchProduct',
              'queryProductDetailInfo', 'previewOrder', 'queryOrderDetailInfo', 'prepareOrder')
SHOP_PROPERTIES = {field: {'type':'number'} for field in ('latitude', 'longitude')}
SHOP_ARGUMENTS = {'type':'object', 'properties':SHOP_PROPERTIES, 'required':list(SHOP_PROPERTIES)}


async def remote(operation, arguments, token):
    result = await call_streamable_http_mcp('https://gwmcp.lkcoffee.com/order/user/mcp',
                                            {'Authorization':'Bearer ' + token}, operation, arguments)
    if operation == 'describe':
        return {'success':True, 'data':[tool.model_dump(by_alias=True, exclude_none=True)
                for tool in result.tools if tool.name in OPERATIONS]}
    result = result.model_dump(by_alias=True, exclude_none=True)
    if result['isError']:
        raise McpToolResultError(result)
    if 'structuredContent' in result:
        return result['structuredContent']
    if len(result['content']) != 1 or result['content'][0]['type'] != 'text':
        return None
    try:
        return json.loads(result['content'][0]['text'])
    except json.JSONDecodeError:
        return None


def query(operation, arguments, payment_intent=None, quote_receipt_ref=None):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code':'LUCKIN_OPERATION_NOT_AVAILABLE'})
    path = os.environ.get('LUCKIN_MCP_TOKEN', '')
    try:
        token = Path(path).read_text().strip() if path else ''
    except FileNotFoundError:
        token = ''
    if not token:
        return receipt('waiting', status={'reason_code':'CREDENTIAL_NOT_CONFIGURED'},
            next={'waiting_on':'owner', 'waiting_detail':AUTH_DETAIL})
    if operation == 'queryShopList':
        errors = [error.message if error.validator == 'required' else f'{error.json_path}: expected {error.validator_value}'
                  for error in Draft202012Validator(SHOP_ARGUMENTS).iter_errors(arguments)]
        if errors:
            return receipt('failed', status={'reason_code':'LUCKIN_ARGUMENTS_INVALID'},
                content=[{'key':'luckin:error', 'text':', '.join(errors), 'provenance':'computed'}])
    now = datetime.now(timezone.utc)
    values, unknowns = [], []
    expiry_text = os.environ.get('LUCKIN_MCP_EXPIRES_AT', '')
    try:
        expiry = datetime.fromisoformat(expiry_text.replace('Z', '+00:00'))
        if expiry.utcoffset() is None:
            raise ValueError('timezone required')
    except ValueError:
        expiry = None
        unknowns.append(unknown_fact('token_expiry', '未配置带时区的官方控制台到期时间，无法设置续期提醒。'))
    if expiry:
        values.append(value('token_expires_at', expiry.isoformat(), 'date-time', 'peer',
                            'luckin:console', now.isoformat()))
        values.append(value('renewal_reminder_at', (expiry - timedelta(days=3)).isoformat(), 'date-time',
                            'computed', 'luckin:console token_expires_at - 3 days', now.isoformat()))
        if expiry <= now:
            return receipt('waiting', status={'reason_code':'CREDENTIAL_EXPIRED'}, values=values,
                next={'waiting_on':'owner', 'waiting_detail':'请在 https://open.lkcoffee.com/mcp 续期并更新到期时间。'})
    if operation == 'prepareOrder':
        return receipt('unknown', status={'reason_code':'LUCKIN_QUOTE_UNIT_UNVERIFIED'}, values=values,
            next={'retry':'forbidden'}, unknowns=unknowns + [unknown_fact('price_unit', '官方金额单位未核实，尚未创建订单。')])

    try:
        result = asyncio.run(remote(operation, arguments, token))
    except Exception as error:
        return classify_mcp_error(error, auth_detail=AUTH_DETAIL, service_prefix='LUCKIN',
            redact=(token,), values=values, unknowns=unknowns,
            transport_unknowns=(unknown_fact('result', '官方服务连接超时或中断。'),))
    if operation == 'queryOrderDetailInfo':
        content = ([{'key':'luckin:queryOrderDetailInfo', 'text':json.dumps(public_data(result['data']), ensure_ascii=False), 'provenance':'observed'}]
                   if isinstance(result, dict) and result.get('success') is True and 'data' in result else [])
        body = receipt('unknown', status={'reason_code':'LUCKIN_PAYMENT_STATUS_UNVERIFIED'}, values=values, content=content, unknowns=unknowns, next={'retry':'forbidden'})
        order_id = arguments.get('orderIdStr', arguments.get('orderId'))
        if isinstance(order_id, str) and order_id:
            body['external_checkout'] = {'kind':'status', 'merchant':'瑞幸咖啡',
                'order_id':order_id, 'payment_status':'unknown'}
        return body
    if not isinstance(result, dict) or not isinstance(result.get('success'), bool):
        return receipt('unknown', status={'reason_code':'LUCKIN_RESPONSE_UNRECOGNIZED'}, values=values,
                       unknowns=unknowns + [unknown_fact('result', '官方服务未返回可识别的业务结果。')])
    if not result['success']:
        message = result.get('message') or result.get('msg')
        return classify_business_error(result, auth_detail=AUTH_DETAIL, service_prefix='LUCKIN',
            detail_text=message if isinstance(message, str) else '', redact=(token,),
            values=values, unknowns=unknowns)
    if operation == 'previewOrder' and isinstance(result.get('data'), dict):
        price = result['data'].get('discountPrice')
        if isinstance(price, (int, float)) and not isinstance(price, bool):
            values.append(value('price', price, 'unknown', 'observed', 'luckin:previewOrder.data.discountPrice', now.isoformat()))
            unknowns.append(unknown_fact('price_unit', '官方文档未标明 discountPrice 的单位，暂不能换算。'))
    if operation == 'previewOrder':
        return receipt('unknown', status={'reason_code':'LUCKIN_QUOTE_UNIT_UNVERIFIED'}, values=values,
            unknowns=unknowns, next={'retry':'forbidden'})
    return receipt('succeeded', values=values, unknowns=unknowns,
        content=[{'key':'luckin:' + operation, 'text':json.dumps(public_data(result['data']), ensure_ascii=False), 'provenance':'observed'}])


def register(host, invoke=query):
    shop_fields = ', '.join(f'{field} ({spec["type"]})' for field, spec in SHOP_PROPERTIES.items())
    # Keep operation validation in query so callers receive a Luckin receipt.
    host.add('luckin_query', invoke, {'type':'object', 'required':['operation','arguments'],
        '$defs':{'queryShopList':SHOP_ARGUMENTS},
        'properties':{'operation':{'type':'string','enum':list(OPERATIONS)},
            'arguments':{'type':'object', 'description':f'queryShopList 必填 {shop_fields}；其他操作用 describe 查询参数。'},
            'payment_intent':{'type':'string','minLength':1}, 'quote_receipt_ref':{'type':'string','minLength':1}},
        'additionalProperties':False}, '用 describe 获取官方参数，再查店、选品、切换规格、预览优惠及订单；prepareOrder 在官方金额单位未核实前返回 unknown，不创建订单。')


if __name__ == '__main__':
    asyncio.run(run(register, 'luckin'))
