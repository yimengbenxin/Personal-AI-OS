import asyncio
import importlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

httpx = importlib.import_module('httpx2' if int(version('mcp').split('.')[0]) >= 2 else 'httpx')
import jsonschema

from capability.packages.mcd.server import server
from capability.packages.mcd.fake import server as fake


class Host:
    def add(self, name, function, schema, description):
        self.call = function


class Contract(unittest.TestCase):
    def setUp(self):
        self.host = Host()
        server.register(self.host)
        self.root = Path(__file__).resolve().parents[4]

    def test_manifest_and_missing_credential(self):
        package = Path(__file__).resolve().parents[1]
        manifest = json.loads((package / 'plugin.json').read_text())
        for schema, value in [('upstream/plugin-1.0.0.schema.json', manifest),
                              ('manifest.v1.schema.json', manifest['extensions']['ai.yimi.capability'])]:
            jsonschema.validate(value, json.loads((self.root / 'capability/contracts' / schema).read_text()))
        with patch.dict(os.environ, {}, clear=True):
            result = self.host.call('order-list', {})
        self.assertEqual(result['status']['state'], 'waiting')
        self.assertIn('open.mcd.cn', result['next']['waiting_detail'])
        jsonschema.validate(result, json.loads((self.root / 'capability/contracts/receipt.v1.schema.json').read_text()))

    def test_order_cannot_be_forwarded_even_if_schema_is_bypassed(self):
        with patch.object(server, 'remote') as remote:
            self.assertEqual(self.host.call('create-order', {})['status']['state'], 'failed')
            with tempfile.TemporaryDirectory() as folder:
                token = Path(folder) / 'fixture'
                token.write_text('synthetic')
                with patch.dict(os.environ, {'MCD_MCP_TOKEN':str(token)}, clear=True):
                    prepared = self.host.call('prepare-order', {})
            self.assertEqual(prepared['status']['reason_code'], 'MCD_QUOTE_REQUIRED')
            remote.assert_not_called()
        self.assertEqual(fake.query('create-order', {})['status']['state'], 'failed')

    def test_sdk_streamable_http_and_price_unit(self):
        calls = []
        def respond(request):
            if request.method in ('GET', 'DELETE'):
                return httpx.Response(405 if request.method == 'GET' else 204)
            message = json.loads(request.content)
            if message['method'] == 'notifications/initialized':
                return httpx.Response(202)
            calls.append((str(request.url), request.headers.get('authorization'), message))
            if message['method'] == 'initialize':
                result = {'protocolVersion':'2025-06-18', 'capabilities':{'tools':{}},
                          'serverInfo':{'name':'fixture', 'version':'1'}}
            elif message['method'] == 'tools/list':
                result = {'tools':[{'name':'calculate-price','inputSchema':{'type':'object'}},
                                  {'name':'create-order','inputSchema':{'type':'object'}}]}
            else:
                text = '字段说明\n## Original Response\n```json\n' + json.dumps({'success':True,'traceId':'quote-1','data':{'price':2200}}) + '\n```'
                result = {'content':[{'type':'text','text':text}]}
            return httpx.Response(200, json={'jsonrpc':'2.0','id':message['id'],'result':result})
        client_class = httpx.AsyncClient
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'
            token.write_text('synthetic')
            with patch.dict(os.environ, {'MCD_MCP_TOKEN':str(token)}, clear=True), \
                 patch.object(httpx, 'AsyncClient', side_effect=lambda **kwargs: client_class(transport=httpx.MockTransport(respond), **kwargs)):
                result = self.host.call('calculate-price', {'storeCode':'fixture'})
                listing = self.host.call('describe', {})
        self.assertEqual(result['status']['state'], 'succeeded')
        self.assertIn('calculate-price', listing['content'][0]['text'])
        self.assertNotIn('create-order', listing['content'][0]['text'])
        self.assertIn('prepare-order', listing['content'][0]['text'])
        self.assertEqual((result['values'][0]['value'], result['values'][0]['unit']), (2200, 'CNY_fen'))
        self.assertEqual(result['external_checkout'], {'kind':'quote','amount':{'value':2200,'unit':'fen'}})
        call = next(item for item in calls if item[2]['method'] == 'tools/call')
        self.assertEqual({key:call[2]['params'][key] for key in ('name', 'arguments')},
                         {'name':'calculate-price', 'arguments':{'storeCode':'fixture'}})
        self.assertEqual(call[0], 'https://mcp.mcd.cn')
        self.assertEqual(call[1], 'Bearer synthetic')
        jsonschema.validate(result, json.loads((self.root / 'capability/contracts/receipt.v1.schema.json').read_text()))

    def test_create_once_preserves_yuan_and_platform_ref_and_never_prints_link(self):
        response = {'success':True, 'data':{'orderId':'order-1', 'payH5Url':'https://example.invalid/pay',
                    'orderDetail':{'realTotalAmount':'22.00'}}}
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'; token.write_text('synthetic')
            with patch.dict(os.environ, {'MCD_MCP_TOKEN':str(token)}, clear=True), \
                 patch.object(server, 'remote', return_value=response) as remote:
                matched = self.host.call('prepare-order', {'storeCode':'fixture'}, 'pi-fixture', 'ledger-quote-1')
                remote.assert_called_once_with('create-order', {'storeCode':'fixture'}, 'synthetic')
                self.assertEqual(matched['external_checkout']['amount'], {'value':'22.00','unit':'yuan'})
                self.assertEqual(matched['external_checkout']['quote_receipt_ref'], 'ledger-quote-1')
                self.assertNotIn('https://', json.dumps(matched['content']))
                response['data']['orderDetail']['realTotalAmount'] = 22.01
                numeric = self.host.call('prepare-order', {}, 'pi-fixture', 'ledger-quote-1')
                self.assertEqual(numeric['external_checkout']['amount'], {'value':'22.01','unit':'yuan'})
                response['data']['orderDetail']['realTotalAmount'] = '22.001'
                unknown = self.host.call('prepare-order', {}, 'pi-fixture', 'ledger-quote-1')
                self.assertEqual(unknown['status']['state'], 'unknown')
                self.assertNotIn('external_checkout', unknown)
                self.assertEqual(unknown['next']['retry'], 'forbidden')
                status = self.host.call('query-order', {'orderId':'queried-order'})
                listing = self.host.call('order-list', {})
                self.assertEqual(listing['status']['state'], 'succeeded')
                self.assertIn('order-1', listing['content'][0]['text'])
                self.assertNotIn('https://', json.dumps(listing))
                for unclear in (None, {'success':False}, {'unexpected':True}):
                    remote.return_value = unclear
                    refreshed = self.host.call('query-order', {'orderId':'queried-order'})
                    self.assertEqual(refreshed['external_checkout'], {'kind':'status','merchant':'麦当劳',
                        'order_id':'queried-order','payment_status':'unknown'})
                remote.return_value = {'success':False, 'message':'门店已打烊' + '！' * 300}
                failed = self.host.call('order-list', {})
                remote.return_value = {'success':False, 'msg':''}
                empty_failed = self.host.call('order-list', {})
        self.assertEqual(status['external_checkout']['payment_status'], 'unknown')
        self.assertNotIn('https://', json.dumps(status))
        self.assertEqual(failed['status']['state'], 'failed')
        self.assertEqual(failed['content'], [{'key':'mcd:error', 'text':('门店已打烊' + '！' * 300)[:300], 'provenance':'observed'}])
        self.assertEqual(empty_failed['content'], [])
        schema = json.loads((self.root / 'capability/contracts/receipt.v1.schema.json').read_text())
        for result in (matched, unknown, status, failed, empty_failed):
            jsonschema.validate(result, schema)

    def test_fake_checkout_lifecycle_without_credentials(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(server, 'official_call') as remote:
            quote = fake.query('calculate-price', {})
            order = fake.query('prepare-order', {}, 'pi-fixture', 'ledger-fixture')
            order_id = order['external_checkout']['order_id']
            unpaid = fake.query('query-order', {'orderId':order_id})
            paid = fake.query('query-order', {'orderId':order_id})
            remote.assert_not_called()
        self.assertEqual(quote['external_checkout']['amount'], {'value':2200,'unit':'fen'})
        self.assertEqual(order['external_checkout']['quote_receipt_ref'], 'ledger-fixture')
        self.assertEqual(unpaid['external_checkout']['payment_status'], 'unpaid')
        self.assertEqual(paid['external_checkout']['payment_status'], 'paid')
        schema = json.loads((self.root / 'capability/contracts/receipt.v1.schema.json').read_text())
        for result in (quote, order, unpaid, paid):
            jsonschema.validate(result, schema)

    def test_auth_and_pre_order_errors_do_not_claim_unconfirmed_order(self):
        from capability.sdk.python.streamable_http import McpToolResultError
        schema = json.loads((self.root / 'capability/contracts/receipt.v1.schema.json').read_text())
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'
            token.write_text('tok-1')
            with patch.dict(os.environ, {'MCD_MCP_TOKEN': str(token)}, clear=True):
                auth_err = McpToolResultError({'isError': True, 'content': [{'type': 'text', 'text': 'token expired tok-1'}]})
                with patch.object(server, 'remote', side_effect=auth_err):
                    q_wait = self.host.call('order-list', {})
                    o_wait = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
                arg_err = McpToolResultError({'isError': True, 'content': [{'type': 'text', 'text': 'invalid storeCode'}]})
                with patch.object(server, 'remote', side_effect=arg_err):
                    o_fail = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
                with patch.object(server, 'remote', side_effect=TimeoutError('stream stalled')):
                    o_unknown = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
                with patch.object(server, 'remote', return_value={'success': False, 'message': 'token expired tok-1'}):
                    q_biz_wait = self.host.call('order-list', {})
                    o_biz_wait = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
                with patch.object(server, 'remote', return_value={'success': False, 'message': '商品售罄 tok-1'}):
                    o_biz_fail = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
                with patch.object(server, 'remote', return_value={'success': True, 'data': {}}):
                    o_no_id = self.host.call('prepare-order', {}, 'pi-1', 'ref-1')
        for item in (q_wait, o_wait, q_biz_wait, o_biz_wait):
            self.assertEqual(item['status'], {'state': 'waiting', 'reason_code': 'CREDENTIAL_EXPIRED'})
            self.assertEqual(item['next']['waiting_on'], 'owner')
            self.assertNotIn('tok-1', json.dumps(item))
            jsonschema.validate(item, schema)
        self.assertEqual(o_fail['status'], {'state': 'failed', 'reason_code': 'MCD_REQUEST_FAILED'})
        self.assertEqual(o_biz_fail['status'], {'state': 'failed', 'reason_code': 'MCD_REQUEST_FAILED'})
        self.assertNotIn('tok-1', json.dumps(o_biz_fail))
        self.assertIn('[REDACTED]', o_biz_fail['content'][0]['text'])
        for uncertain in (o_unknown, o_no_id):
            self.assertEqual(uncertain['status'], {'state': 'unknown', 'reason_code': 'MCD_ORDER_UNCONFIRMED'})
            self.assertEqual(uncertain['next']['retry'], 'forbidden')
            jsonschema.validate(uncertain, schema)
        jsonschema.validate(o_fail, schema)
        jsonschema.validate(o_biz_fail, schema)


if __name__ == '__main__':
    unittest.main()
