"""Synthetic checkout lifecycle; never reads credentials or calls the network."""
import asyncio
from datetime import datetime, timezone

from capability.packages.luckin.server.server import OPERATIONS, register, run
from capability.sdk.python.yimi_receipt import effect, receipt, value

_orders = {}


def query(operation, arguments, payment_intent=None, quote_receipt_ref=None):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code':'LUCKIN_OPERATION_NOT_AVAILABLE'})
    if operation == 'previewOrder':
        body = receipt('succeeded', values=[value('price', 1600, 'CNY_fen', 'observed',
            'luckin:fake.previewOrder.data.price', datetime.now(timezone.utc).isoformat())])
        body['external_checkout'] = {'kind':'quote', 'amount':{'value':1600, 'unit':'fen'}}
        return body
    if operation == 'prepareOrder':
        if not payment_intent or not quote_receipt_ref:
            return receipt('waiting', status={'reason_code':'LUCKIN_QUOTE_REQUIRED'})
        order_id = 'luckin-fake-' + str(len(_orders) + 1)
        _orders[order_id] = 0
        body = receipt('succeeded', effects=[effect('owner_data', order_id, 'create_order', 'service_ack', 'luckin:fake', order_id)])
        body['external_checkout'] = {'kind':'order', 'merchant':'瑞幸咖啡', 'order_id':order_id,
            'amount':{'value':'16.00', 'unit':'yuan'}, 'qr_url':'https://example.invalid/qr/' + order_id,
            'quote_receipt_ref':quote_receipt_ref}
        return body
    if operation == 'queryOrderDetailInfo':
        order_id = arguments.get('orderIdStr')
        if isinstance(order_id, str) and order_id:
            status = 'unknown' if order_id not in _orders else 'unpaid' if _orders[order_id] == 0 else 'paid'
            if order_id in _orders:
                _orders[order_id] += 1
            body = receipt('succeeded')
            body['external_checkout'] = {'kind':'status', 'merchant':'瑞幸咖啡', 'order_id':order_id, 'payment_status':status}
            return body
    return receipt('succeeded', content=[{'key':'luckin:' + operation, 'text':'测试数据', 'provenance':'observed'}])


if __name__ == '__main__':
    asyncio.run(run(lambda host: register(host, query), 'luckin'))
