"""McDonald's official MCP queries and unreleased order preparation."""
import asyncio
from datetime import datetime, timezone
import re
import json
import os
from pathlib import Path

from capability.sdk.python.streamable_http import (
    McpToolResultError,
    call_streamable_http_mcp,
    classify_business_error,
    classify_mcp_error,
)
from capability.sdk.python.yimi_receipt import effect, receipt, unknown_fact, value

AUTH_DETAIL = '请在 https://open.mcd.cn/mcp 登录并激活 MCP Token。'
OPERATIONS = ('describe', 'query-nearby-stores', 'delivery-query-stores', 'query-meals',
              'query-meal-detail', 'query-store-coupons', 'query-promotions',
              'calculate-price', 'query-order', 'order-list', 'prepare-order')


def public_data(data):
    if isinstance(data, dict):
        return {key:public_data(value) for key, value in data.items()
                if key not in ('payH5Url', 'payOrderUrl', 'payOrderQrCodeUrl', 'payment_url', 'qr_url')}
    if isinstance(data, list):
        return [public_data(value) for value in data]
    return data


async def official_call(url, headers, operation, arguments):
    return await call_streamable_http_mcp(url, headers, operation, arguments)


async def remote(operation, arguments, token):
    result = await official_call('https://mcp.mcd.cn', {'Authorization':'Bearer ' + token}, operation, arguments)
    if operation == 'describe':
        listing = {'success': True, 'data': [tool.model_dump(by_alias=True, exclude_none=True)
                for tool in result.tools if tool.name in OPERATIONS or tool.name == 'create-order']}
        for tool in listing['data']:
            if tool['name'] == 'create-order':
                tool['name'] = 'prepare-order'
        return listing
    result = result.model_dump(by_alias=True, exclude_none=True)
    if result['isError']:
        raise McpToolResultError(result)
    if 'structuredContent' in result:
        return result['structuredContent']
    if len(result['content']) != 1 or result['content'][0]['type'] != 'text':
        return None
    text = result['content'][0]['text'].strip()
    if '## Original Response' in text:
        text = text.split('## Original Response', 1)[1].strip()
        if text.startswith('```json'):
            text = text[len('```json'):].strip()
    try:
        return json.JSONDecoder().raw_decode(text)[0]
    except json.JSONDecodeError:
        return {'text_only':result['content'][0]['text']}


def query(operation, arguments, payment_intent=None, quote_receipt_ref=None):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code': 'MCD_OPERATION_NOT_AVAILABLE'})
    path = os.environ.get('MCD_MCP_TOKEN', '')
    try:
        token = Path(path).read_text().strip() if path else ''
    except FileNotFoundError:
        token = ''
    if not token:
        return receipt('waiting', status={'reason_code': 'CREDENTIAL_NOT_CONFIGURED'},
            next={'waiting_on':'owner', 'waiting_detail':AUTH_DETAIL})
    if operation == 'prepare-order':
        if not payment_intent or not quote_receipt_ref:
            return receipt('waiting', status={'reason_code':'MCD_QUOTE_REQUIRED'},
                next={'waiting_on':'owner', 'waiting_detail':'需要付款意图与平台报价回执。'})
        return asyncio.run(create_order(arguments, quote_receipt_ref, token))
    try:
        result = asyncio.run(remote(operation, arguments, token))
    except Exception as error:
        return classify_mcp_error(error, auth_detail=AUTH_DETAIL, service_prefix='MCD', redact=(token,),
            transport_unknowns=(unknown_fact('result', '官方服务连接超时或中断。'),))
    if operation == 'query-order':
        content = ([{'key':'mcd:query-order', 'text':json.dumps(public_data(result['data']), ensure_ascii=False), 'provenance':'observed'}]
                   if isinstance(result, dict) and result.get('success') is True and 'data' in result else [])
        body = receipt('unknown', status={'reason_code':'MCD_PAYMENT_STATUS_UNVERIFIED'}, content=content, next={'retry':'forbidden'})
        order_id = arguments.get('orderId')
        if isinstance(order_id, str) and order_id:
            body['external_checkout'] = {'kind':'status', 'merchant':'麦当劳',
                'order_id':order_id, 'payment_status':'unknown'}
        return body
    if isinstance(result, dict) and 'text_only' in result:
        return receipt('unknown', status={'reason_code':'MCD_TEXT_RESPONSE'},
            unknowns=[unknown_fact('result', '官方返回文本，未识别为结构化结果。')])
    if not isinstance(result, dict) or not isinstance(result.get('success'), bool):
        return receipt('unknown', status={'reason_code':'MCD_RESPONSE_UNRECOGNIZED'},
            unknowns=[unknown_fact('result', '官方服务未返回可识别的业务结果。')])
    if not result['success']:
        message = result.get('message') or result.get('msg')
        return classify_business_error(result, auth_detail=AUTH_DETAIL, service_prefix='MCD',
            detail_text=message if isinstance(message, str) else '', redact=(token,))
    data = result.get('data')
    if operation == 'calculate-price':
        price = data.get('price') if isinstance(data, dict) else None
        if type(price) is not int:
            return receipt('unknown', status={'reason_code':'MCD_PRICE_UNRECOGNIZED'})
        body = receipt('succeeded', values=[value('price', price, 'CNY_fen', 'observed',
            'mcd:calculate-price.data.price', datetime.now(timezone.utc).isoformat())])
        body['external_checkout'] = {'kind':'quote', 'amount':{'value':price, 'unit':'fen'}}
        return body
    return receipt('succeeded', content=[{'key':'mcd:' + operation,
        'text':json.dumps(public_data(data), ensure_ascii=False), 'provenance':'observed'}])


async def create_order(arguments, quote_receipt_ref, token):
    """Create exactly once. The platform owns quote admission and amount comparison."""
    try:
        result = await remote('create-order', arguments, token)
    except Exception as error:
        return classify_mcp_error(error, auth_detail=AUTH_DETAIL, service_prefix='MCD', redact=(token,),
            transport_state='unknown', transport_reason='MCD_ORDER_UNCONFIRMED', retry='forbidden',
            transport_unknowns=(unknown_fact('order', '请查询订单，切勿重复建单。'),))
    if isinstance(result, dict) and result.get('success') is False and not (isinstance(result.get('data'), dict) and result['data'].get('orderId')):
        message = result.get('message') or result.get('msg')
        return classify_business_error(result, auth_detail=AUTH_DETAIL, service_prefix='MCD',
            detail_text=message if isinstance(message, str) else '', redact=(token,))
    data = result.get('data') if isinstance(result, dict) and result.get('success') is True else None
    order_id = data.get('orderId') if isinstance(data, dict) else None
    if not isinstance(order_id, str) or not order_id:
        return receipt('unknown', status={'reason_code':'MCD_ORDER_UNCONFIRMED'},
            next={'retry':'forbidden'}, unknowns=[unknown_fact('order', '请查询订单，切勿重复建单。')])
    effects = [effect('owner_data', order_id, 'create_order', 'service_ack', 'mcd:create-order', order_id)]
    detail = data.get('orderDetail')
    amount = detail.get('realTotalAmount') if isinstance(detail, dict) else None
    if type(amount) in (int, float):
        amount = str(amount)
    link = data.get('payH5Url')
    if (not isinstance(amount, str) or not re.fullmatch(r'(0|[1-9]\d*)(\.\d{1,2})?', amount)
            or not isinstance(link, str) or not link):
        return receipt('unknown', status={'reason_code':'MCD_ORDER_UNCONFIRMED'}, effects=effects,
            next={'retry':'forbidden'}, unknowns=[unknown_fact('order', '订单已创建，金额或付款链接未识别，请查询订单。')])
    body = receipt('succeeded', effects=effects)
    body['external_checkout'] = {'kind':'order', 'merchant':'麦当劳', 'order_id':order_id,
        'amount':{'value':amount, 'unit':'yuan'}, 'payment_url':link,
        'quote_receipt_ref':quote_receipt_ref}
    return body


def register(host, invoke=query):
    host.add('mcd_query', invoke, {'type':'object', 'required':['operation','arguments'],
        'properties':{'operation':{'type':'string','enum':list(OPERATIONS)}, 'arguments':{'type':'object'},
            'payment_intent':{'type':'string','minLength':1}, 'quote_receipt_ref':{'type':'string','minLength':1}},
        'additionalProperties':False}, '用 describe 获取官方工具参数，再查询门店、菜单、算价和订单；prepare-order 使用平台报价回执创建一次订单，付款链接仅在结构化回执中。')


async def run(register_tools=register, name='mcd'):
    from capability.hosts.python import Host
    from mcp.server.stdio import stdio_server
    host = Host()
    register_tools(host)
    server = host.server(name)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == '__main__':
    asyncio.run(run())
