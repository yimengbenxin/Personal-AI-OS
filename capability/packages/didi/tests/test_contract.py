import asyncio
import importlib
from importlib.metadata import version
import io
import json
import logging
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

httpx = importlib.import_module('httpx2' if int(version('mcp').split('.')[0]) >= 2 else 'httpx')
import jsonschema
import yaml

from capability.packages.didi.server import server
from capability.packages.didi.fake import server as fake


class Contract(unittest.TestCase):
    def setUp(self):
        self.package = Path(__file__).resolve().parents[1]
        self.contracts = self.package.parents[1] / 'contracts'
        self.schema = json.loads((self.contracts / 'receipt.v1.schema.json').read_text())

    def test_official_packages_serve_stdio_without_credentials(self):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        root = Path(__file__).resolve().parents[4]
        cases = [
            ('didi', 'didi_query', {'operation':'taxi_estimate', 'arguments':{}}, 'CREDENTIAL_NOT_CONFIGURED'),
            ('amap', 'amap_query', {'operation':'maps_weather', 'arguments':{'city':'杭州'}}, 'AMAP_KEY_UNAVAILABLE'),
            ('mcd', 'mcd_query', {'operation':'query-meals', 'arguments':{}}, 'CREDENTIAL_NOT_CONFIGURED'),
            ('luckin', 'luckin_query', {'operation':'queryShopList', 'arguments':{}}, 'CREDENTIAL_NOT_CONFIGURED'),
            ('flyai', 'flyai_search', {'operation':'search-flight', 'arguments':{}}, 'FLYAI_ARGUMENTS_INVALID'),
        ]
        async def check():
            for package, tool, arguments, reason in cases:
                params = StdioServerParameters(command=sys.executable,
                    args=['-B', str(root / 'capability/packages' / package / 'server/server.py')],
                    env={'PATH':os.defpath, 'PYTHONPATH':str(root), 'PYTHONDONTWRITEBYTECODE':'1'})
                async with stdio_client(params) as streams, ClientSession(*streams[:2]) as session:
                    await session.initialize()
                    self.assertIn(tool, [item.name for item in (await session.list_tools()).tools])
                    result = await session.call_tool(tool, arguments)
                    self.assertEqual(result.model_dump(by_alias=True)['structuredContent']['status']['reason_code'], reason)
        asyncio.run(check())

    def test_manifest_fake_and_order_gate(self):
        manifest = json.loads((self.package / 'plugin.json').read_text())
        ext = manifest['extensions']['ai.yimi.capability']
        self.assertEqual(ext['tools']['didi_query']['effect'], 'observe')
        for schema, item in [('upstream/plugin-1.0.0.schema.json', manifest), ('manifest.v1.schema.json', ext)]:
            jsonschema.validate(item, json.loads((self.contracts / schema).read_text()))
        host = Mock()
        server.register(host)
        self.assertEqual([call.args[0] for call in host.add.call_args_list], ['didi_query'])
        for case in yaml.safe_load((self.package / 'tests/contract.yaml').read_text())['fixtures']:
            result = fake.query(**case['args'])
            self.assertEqual(result['status']['state'], case['state'])
            jsonschema.validate(result, self.schema)
        with patch.dict(os.environ, {}, clear=True):
            result = server.query('taxi_estimate', {})
        self.assertEqual(result['status']['reason_code'], 'CREDENTIAL_NOT_CONFIGURED')
        with tempfile.TemporaryDirectory(dir=self.package / 'tests') as folder:
            token = Path(folder) / 'fixture'
            token.write_text('synthetic')
            with patch.dict(os.environ, {'DIDI_MCP_KEY':str(token)}, clear=True), patch.object(server, 'remote') as remote:
                for operation in ('taxi_create_order', 'taxi_cancel_order'):
                    self.assertEqual(server.query(operation, {})['status']['state'], 'failed')
                self.assertEqual(server.query('prepare_ride', {})['status']['reason_code'], 'RIDE_INTEGRATION_PENDING')
                remote.assert_not_called()

    def test_official_protocol_estimate_map_and_app_link(self):
        stream = io.StringIO()
        root = logging.getLogger()
        handler = logging.StreamHandler(stream)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        root.addHandler(handler)
        self.addCleanup(root.setLevel, old_level)
        self.addCleanup(root.removeHandler, handler)
        calls = []
        def respond(request):
            if request.method in ('GET', 'DELETE'):
                return httpx.Response(405 if request.method == 'GET' else 204)
            message = json.loads(request.content)
            if message['method'] == 'notifications/initialized':
                return httpx.Response(202)
            calls.append((request.url, message))
            if message['method'] == 'initialize':
                body = {'protocolVersion':'2025-06-18','capabilities':{'tools':{}},
                        'serverInfo':{'name':'fixture','version':'1'}}
            elif message['method'] == 'tools/list':
                body = {'tools':[{'name':name,'inputSchema':{'type':'object'}}
                                 for name in ('maps_textsearch','taxi_estimate','taxi_generate_ride_app_link','taxi_query_order')]}
            elif message['params']['name'] == 'maps_textsearch':
                name = message['params']['arguments']['keywords']
                location = {'A':{'lng':120.1,'lat':30.2}, 'B':{'lng':120.2,'lat':30.3}}[name]
                body = {'content':[{'type':'text','text':json.dumps([{'display_name':name,'location':location}])}]}
            else:
                data = {'taxi_estimate':{'traceId':'trace-1','items':[{'productCategory':'1','productName':'快车','priceText':'75'},
                                                                     {'productCategory':'2','productName':'优享','priceText':'92'}]},
                        'taxi_generate_ride_app_link':{'url':'https://example.test/ride'},
                        'taxi_query_order':{'map':{'eta':'5','distanceKm':'1.2'}}}[message['params']['name']]
                body = {'content':[{'type':'text','text':'官方响应'}], 'structuredContent':data}
            return httpx.Response(200, json={'jsonrpc':'2.0','id':message['id'],'result':body})
        client_class = httpx.AsyncClient
        with tempfile.TemporaryDirectory(dir=self.package / 'tests') as folder:
            token = Path(folder) / 'fixture'
            token.write_text('synthetic&value')
            with patch.dict(os.environ, {'DIDI_MCP_KEY':str(token)}, clear=True), \
                 patch.object(httpx, 'AsyncClient', side_effect=lambda **kwargs: client_class(transport=httpx.MockTransport(respond), **kwargs)):
                place = server.query('maps_textsearch', {'keywords':'A','city':'杭州市'})
                destination = server.query('maps_textsearch', {'keywords':'B','city':'杭州市'})
                quote_arguments = {'from_lng':'120.1','from_lat':'30.2','from_name':'A',
                                   'to_lng':'120.2','to_lat':'30.3','to_name':'B'}
                quote = server.query('taxi_estimate', quote_arguments)
                link = server.query('taxi_generate_ride_app_link',
                                    {key:value for key, value in quote_arguments.items() if not key.endswith('_name')})
                trip = server.query('taxi_query_order', {'order_id':'order-1'})
        self.assertEqual(json.loads(place['content'][0]['text'])[0]['display_name'], 'A')
        self.assertEqual(json.loads(destination['content'][0]['text'])[0]['display_name'], 'B')
        values = {item['key']:item for item in quote['values']}
        self.assertEqual(values['estimate_trace_id']['value'], 'trace-1')
        self.assertEqual([(item['value'], item['unit'], item['source']) for item in quote['values'] if item['key'] == 'estimate'],
                         [('75', 'CNY_text', 'didi:taxi_estimate.items[0].priceText'),
                          ('92', 'CNY_text', 'didi:taxi_estimate.items[1].priceText')])
        self.assertEqual(json.loads(link['content'][0]['text'])['url'], 'https://example.test/ride')
        self.assertNotIn('https://example.test/ride', stream.getvalue())
        self.assertEqual({item['key']:item['unit'] for item in trip['values']}, {'eta':'minute','distanceKm':'km'})
        call = next(item for item in calls if item[1]['method']=='tools/call')
        self.assertEqual(call[0].host, 'mcp.didichuxing.com')
        self.assertEqual(call[0].path, '/mcp-servers')
        self.assertEqual(dict(call[0].params), {'key':'synthetic&value'})
        estimate = next(message for _, message in calls if message['method'] == 'tools/call'
                        and message['params']['name'] == 'taxi_estimate')
        self.assertEqual(estimate['params']['arguments'], quote_arguments)
        searches = [message['params']['arguments'] for _, message in calls if message['method'] == 'tools/call'
                    and message['params']['name'] == 'maps_textsearch']
        self.assertEqual(searches, [{'keywords':'A','city':'杭州市'}, {'keywords':'B','city':'杭州市'}])
        for item in (place, destination, quote, link, trip):
            jsonschema.validate(item, self.schema)

    def test_transport_error_does_not_disclose_url_credential(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        root = logging.getLogger()
        old_level = root.level
        root.setLevel(logging.DEBUG)
        root.addHandler(handler)
        client_class = httpx.AsyncClient
        def fail(request):
            raise httpx.ConnectError('transport failed: ' + str(request.url), request=request)
        try:
            with tempfile.TemporaryDirectory(dir=self.package / 'tests') as folder:
                token = Path(folder) / 'fixture'
                token.write_text('synthetic-private')
                with patch.dict(os.environ, {'DIDI_MCP_KEY':str(token)}, clear=True), \
                     patch.object(httpx, 'AsyncClient', side_effect=lambda **kwargs: client_class(transport=httpx.MockTransport(fail), **kwargs)):
                    result = server.query('taxi_estimate', {})
            self.assertEqual(result['status']['state'], 'unknown')
            self.assertNotIn('synthetic-private', stream.getvalue())
            self.assertNotIn('synthetic-private', json.dumps(result))
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)

    def test_unreleased_ride_uses_frozen_trace_and_category(self):
        frozen = {'origin':'A','destination':'B','product_name':'快车','product_category':'1',
                  'estimated_price':'75 元','estimate_trace_id':'trace-1'}
        with patch.object(server, 'remote', return_value={'orderId':'order-1','status':'匹配中'}) as remote:
            result = asyncio.run(server.create_ride(frozen, 'synthetic'))
        self.assertEqual(remote.await_args.args[:2], ('taxi_create_order',
                         {'product_category':'1','estimate_trace_id':'trace-1'}))
        self.assertEqual(result['effects'][0]['kind'], 'physical')
        jsonschema.validate(result, self.schema)


if __name__ == '__main__':
    unittest.main()
