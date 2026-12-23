import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import importlib
from importlib.metadata import version
httpx = importlib.import_module('httpx2' if int(version('mcp').split('.')[0]) >= 2 else 'httpx')
import jsonschema
import yaml

from capability.packages.luckin.server import server
from capability.packages.luckin.fake import server as fake
from capability.packages.load import bind_runtime


class Contract(unittest.TestCase):
    def setUp(self):
        self.package = Path(__file__).resolve().parents[1]
        self.contracts = self.package.parents[1] / 'contracts'
        self.schema = json.loads((self.contracts / 'receipt.v1.schema.json').read_text())

    def test_manifest_fake_and_missing_credential(self):
        manifest = json.loads((self.package / 'plugin.json').read_text())
        for schema, item in [('upstream/plugin-1.0.0.schema.json', manifest),
                             ('manifest.v1.schema.json', manifest['extensions']['ai.yimi.capability'])]:
            jsonschema.validate(item, json.loads((self.contracts / schema).read_text()))
        for case in yaml.safe_load((self.package / 'tests/contract.yaml').read_text())['fixtures']:
            result = fake.query(**case['args'])
            self.assertEqual(result['status']['state'], case['state'])
            jsonschema.validate(result, self.schema)
        with patch.dict(os.environ, {}, clear=True):
            result = server.query('queryShopList', {})
        self.assertEqual(result['status']['reason_code'], 'CREDENTIAL_NOT_CONFIGURED')
        self.assertIn('open.lkcoffee.com/mcp', result['next']['waiting_detail'])
        jsonschema.validate(result, self.schema)

    def test_official_protocol_expiry_and_unverified_price_unit(self):
        calls = []
        def respond(request):
            if request.method in ('GET', 'DELETE'):
                return httpx.Response(405 if request.method == 'GET' else 204)
            message = json.loads(request.content)
            if message['method'] == 'notifications/initialized':
                return httpx.Response(202)
            calls.append((str(request.url), request.headers.get('authorization'), message))
            if message['method'] == 'initialize':
                body = {'protocolVersion':'2025-06-18', 'capabilities':{'tools':{}},
                        'serverInfo':{'name':'fixture','version':'1'}}
            elif message['method'] == 'tools/list':
                body = {'tools':[{'name':'previewOrder','inputSchema':{'type':'object'}}]}
            else:
                body = {'content':[{'type':'text','text':json.dumps({'code':0,'success':True,
                         'data':{'discountPrice':16, 'couponCodeList':['coupon-1']}})}]}
            return httpx.Response(200, json={'jsonrpc':'2.0','id':message['id'],'result':body})
        client_class = httpx.AsyncClient
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'
            token.write_text('synthetic')
            env = {'LUCKIN_MCP_TOKEN':str(token), 'LUCKIN_MCP_EXPIRES_AT':'2099-04-10T10:30:00+08:00'}
            definition = json.loads((self.package / 'mcp.json').read_text())['mcpServers']['luckin']
            loaded = bind_runtime(definition, {}, ['LUCKIN_MCP_TOKEN'], env)
            with patch.dict(os.environ, loaded['env'], clear=True), \
                 patch.object(httpx, 'AsyncClient', side_effect=lambda **kwargs: client_class(transport=httpx.MockTransport(respond), **kwargs)):
                result = server.query('previewOrder', {'deptId':1,'productList':[]})
                waiting = server.query('prepareOrder', {})
        call = next(item for item in calls if item[2]['method'] == 'tools/call')
        self.assertEqual(call[0], 'https://gwmcp.lkcoffee.com/order/user/mcp')
        self.assertEqual(call[1], 'Bearer synthetic')
        self.assertEqual(call[2]['params']['name'], 'previewOrder')
        values = {item['key']:item for item in result['values']}
        self.assertEqual(values['renewal_reminder_at']['value'], '2099-04-07T10:30:00+08:00')
        self.assertEqual((values['price']['value'], values['price']['unit']), (16, 'unknown'))
        self.assertEqual(waiting['status']['reason_code'], 'LUCKIN_QUOTE_UNIT_UNVERIFIED')
        self.assertEqual(result['status']['state'], 'unknown')
        self.assertNotIn('external_checkout', result)
        self.assertTrue(any(item['about']=='price_unit' for item in result['unknowns']))
        for item in (result, waiting):
            jsonschema.validate(item, self.schema)

    def test_prepare_never_creates_with_undocumented_unit_and_status_never_leaks_link(self):
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'; token.write_text('synthetic')
            env = {'LUCKIN_MCP_TOKEN':str(token), 'LUCKIN_MCP_EXPIRES_AT':'2099-04-10T10:30:00+08:00'}
            response = {'success':True,'data':{'orderIdStr':'order-1','needPay':False,
                'payOrderUrl':'https://example.invalid/pay',
                'orderDetail':{'payOrderQrCodeUrl':'https://example.invalid/qr'}}}
            with patch.dict(os.environ, env, clear=True), patch.object(server, 'remote', return_value=response) as remote:
                prepared = server.query('prepareOrder', {}, 'pi-fixture', 'ledger-fixture')
                remote.assert_not_called()
                status = server.query('queryOrderDetailInfo', {'orderIdStr':'queried-order'})
                for unclear in (None, {'success':False}, {'unexpected':True}):
                    remote.return_value = unclear
                    refreshed = server.query('queryOrderDetailInfo', {'orderIdStr':'queried-order'})
                    self.assertEqual(refreshed['external_checkout'], {'kind':'status','merchant':'瑞幸咖啡',
                        'order_id':'queried-order','payment_status':'unknown'})
            with patch.dict(os.environ, {'LUCKIN_MCP_TOKEN':str(token)}, clear=True), \
                 patch.object(server, 'remote', return_value={'success':True, 'data':{'shops':[]}}) as remote:
                for arguments in ({}, {'latitude':'31.23'}):
                    invalid = server.query('queryShopList', arguments)
                    self.assertEqual(invalid['status']['state'], 'failed')
                    for field in ('latitude', 'longitude'):
                        self.assertIn(field, invalid['content'][0]['text'])
                    jsonschema.validate(invalid, self.schema)
                remote.assert_not_called()
                coordinates = {'latitude':31.23, 'longitude':121.47}
                queried = server.query('queryShopList', coordinates)
                remote.assert_awaited_once_with('queryShopList', coordinates, 'synthetic')
                remote.return_value = {'success':False, 'msg':'门店已打烊' + '！' * 300}
                failed = server.query('queryShopList', coordinates)
                remote.return_value = {'success':False, 'message':''}
                empty_failed = server.query('queryShopList', coordinates)
        self.assertEqual(prepared['status']['state'], 'unknown')
        self.assertNotIn('external_checkout', prepared)
        self.assertEqual(prepared['next']['retry'], 'forbidden')
        self.assertEqual(status['external_checkout']['payment_status'], 'unknown')
        self.assertIn('order-1', status['content'][0]['text'])
        self.assertNotIn('https://', json.dumps(status))
        self.assertEqual(queried['status']['state'], 'succeeded')
        self.assertTrue(any(item['about']=='token_expiry' for item in queried['unknowns']))
        self.assertEqual(failed['status']['state'], 'failed')
        self.assertEqual(failed['content'], [{'key':'luckin:error', 'text':('门店已打烊' + '！' * 300)[:300], 'provenance':'observed'}])
        self.assertEqual(empty_failed['content'], [])
        for result in (prepared, status, queried, failed, empty_failed):
            jsonschema.validate(result, self.schema)

    def test_fake_checkout_emits_a_qr_and_separate_payment_status(self):
        quote = fake.query('previewOrder', {})
        order = fake.query('prepareOrder', {}, 'intent', 'platform-quote')
        checkout = order['external_checkout']
        self.assertEqual(quote['external_checkout']['amount'], {'value':1600, 'unit':'fen'})
        self.assertEqual(checkout['quote_receipt_ref'], 'platform-quote')
        self.assertIn('qr_url', checkout)
        for expected in ('unpaid', 'paid'):
            status = fake.query('queryOrderDetailInfo', {'orderIdStr':checkout['order_id']})
            self.assertEqual(status['external_checkout']['payment_status'], expected)

    def test_auth_failure_returns_waiting_on_owner_preserving_expiry_facts(self):
        from capability.sdk.python.streamable_http import McpToolResultError
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / 'fixture'
            token.write_text('tok-1')
            env = {'LUCKIN_MCP_TOKEN': str(token), 'LUCKIN_MCP_EXPIRES_AT': '2099-04-10T10:30:00+08:00'}
            err = McpToolResultError({'isError': True, 'content': [{'type': 'text', 'text': 'Unauthorized tok-1'}]})
            with patch.dict(os.environ, env, clear=True), patch.object(server, 'remote', side_effect=err):
                waiting = server.query('previewOrder', {'deptId': 1})
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(server, 'remote', return_value={'success': False, 'message': '登录已过期 tok-1'}):
                biz_waiting = server.query('previewOrder', {'deptId': 1})
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(server, 'remote', return_value={'success': False, 'message': '门店异常 tok-1'}):
                biz_failed = server.query('previewOrder', {'deptId': 1})
        for item in (waiting, biz_waiting):
            self.assertEqual(item['status'], {'state': 'waiting', 'reason_code': 'CREDENTIAL_EXPIRED'})
            self.assertEqual(item['next']['waiting_on'], 'owner')
            self.assertTrue(any(row['key'] == 'token_expires_at' for row in item['values']))
            self.assertNotIn('tok-1', json.dumps(item))
            jsonschema.validate(item, self.schema)
        self.assertEqual(biz_failed['status'], {'state': 'failed', 'reason_code': 'LUCKIN_REQUEST_FAILED'})
        self.assertNotIn('tok-1', json.dumps(biz_failed))
        self.assertIn('[REDACTED]', biz_failed['content'][0]['text'])
        jsonschema.validate(biz_failed, self.schema)


if __name__ == '__main__':
    unittest.main()
