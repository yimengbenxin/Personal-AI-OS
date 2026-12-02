"""Synthetic checkout lifecycle; never reads credentials or calls the network."""
import asyncio
from datetime import datetime, timezone

from capability.packages.mcd.server.server import OPERATIONS, register, run
from capability.sdk.python.yimi_receipt import effect, receipt, value

_orders = {}


def query(operation, arguments, payment_intent=None, quote_receipt_ref=None):
    if operation not in OPERATIONS:
        return receipt('failed', status={'reason_code':'MCD_OPERATION_NOT_AVAILABLE'})
    body = receipt('succeeded')
    if operation == 'calculate-price':
        body['values'] = [value('price', 2200, 'CNY_fen', 'observed',
            'mcd:fake.calculate-price.data.price', datetime.now(timezone.utc).isoformat())]
        body['external_checkout'] = {'kind':'quote', 'amount':{'value':2200, 'unit':'fen'}}
    elif operation == 'prepare-order':
        if not payment_intent or not quote_receipt_ref:
            return receipt('waiting', status={'reason_code':'MCD_QUOTE_REQUIRED'})
        order_id = 'mcd-fake-' + str(len(_orders) + 1)
        _orders[order_id] = 0
        body['effects'] = [effect('owner_data', order_id, 'create_order', 'service_ack', 'mcd:fake', order_id)]
        body['external_checkout'] = {'kind':'order', 'merchant':'麦当劳', 'order_id':order_id,
            'amount':{'value':'22.00', 'unit':'yuan'}, 'payment_url':'https://example.invalid/checkout/' + order_id,
            'quote_receipt_ref':quote_receipt_ref}
    elif operation == 'query-order':
        order_id = arguments.get('orderId')
        status = 'unknown'
        if order_id in _orders:
            status = 'unpaid' if _orders[order_id] == 0 else 'paid'
            _orders[order_id] += 1
        if not isinstance(order_id, str) or not order_id:
            return receipt('unknown', status={'reason_code':'MCD_ORDER_UNCONFIRMED'})
        body['external_checkout'] = {'kind':'status', 'merchant':'麦当劳',
            'order_id':order_id, 'payment_status':status}
    else:
        body['content'] = [{'key':'mcd:' + operation, 'text':'测试数据', 'provenance':'observed'}]
    return body


if __name__ == '__main__':
    asyncio.run(run(lambda host: register(host, query)))
