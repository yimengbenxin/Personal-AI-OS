"""The capability route translates known identity failures without changing native resolution."""
import ast
import asyncio
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('recipient_contract', ROOT / 'integrations/hermes/personal_aios/send_recipients.py')
recipients = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recipients)

# Load the production route without booting the native server/model/plugin lifecycle.
tree = ast.parse((ROOT / 'integrations/hermes/personal_aios/run_api.py').read_text())
route = next(node for node in ast.walk(tree) if isinstance(node, ast.AsyncFunctionDef) and node.name == 'capability_operation')
namespace = {'asyncio': asyncio, '__package__': 'integrations.hermes.personal_aios',
             'web': web}
exec(compile(ast.Module(body=[route], type_ignores=[]), '<production capability route>', 'exec'), namespace)


class RecipientRouteErrors(unittest.TestCase):
    def invoke(self, operation, transport=True):
        module = types.ModuleType('integrations.hermes.personal_aios.capability_runtime')
        module.operation = operation
        async def body():
            return {'recipient': 'wechat:同名'}
        request = types.SimpleNamespace(match_info={'operation': 'resolve-send-recipient'}, json=body)
        server = types.SimpleNamespace(_check_auth=lambda request: None)
        async def over_http():
            app = web.Application()
            async def handler(request):
                return await namespace['capability_operation'](server, request)
            app.router.add_post('/v1/paios/capability/{operation}', handler)
            async with TestClient(TestServer(app)) as client:
                response = await client.post('/v1/paios/capability/resolve-send-recipient', json=await body())
                return response.status, await response.json()
        with patch.dict(sys.modules, {'integrations.hermes.personal_aios.capability_runtime': module}):
            return asyncio.run(over_http() if transport else namespace['capability_operation'](server, request))

    def test_native_resolution_failures_are_typed_409(self):
        for rows, code in [([], 'SEND_RECIPIENT_UNRESOLVED'),
                           ([{'id': 'one', 'name': '同名'}, {'id': 'two', 'name': '同名'}], 'SEND_RECIPIENT_AMBIGUOUS')]:
            with self.subTest(code=code):
                def resolve(name, body):
                    return recipients.wechat_recipient(body['recipient'], {'platforms': {'wechat': rows}})
                status, body = self.invoke(resolve)
                self.assertEqual(status, 409)
                self.assertEqual(body, {'error': {'code': code}})

    def test_unexpected_value_error_propagates(self):
        def broken(name, body):
            raise ValueError('unexpected native defect')
        with self.assertRaisesRegex(ValueError, 'unexpected native defect'):
            self.invoke(broken, transport=False)

    def test_success_keeps_native_result(self):
        self.assertEqual(self.invoke(lambda name, body: {'target': 'wechat:id:one'}),
                         (200, {'target': 'wechat:id:one'}))

    def test_production_prepare_phone_routes_case_insensitive_wechat_and_maps_unresolved_channels_to_409(self):
        from integrations.hermes.personal_aios import capability_runtime
        from gateway import channel_directory
        server = types.SimpleNamespace(_check_auth=lambda request: None)

        async def call_route(recipient):
            app = web.Application()
            async def handler(request):
                return await namespace['capability_operation'](server, request)
            app.router.add_post('/v1/paios/capability/{operation}', handler)
            async with TestClient(TestServer(app)) as client:
                response = await client.post('/v1/paios/capability/resolve-send-recipient',
                                             json={'recipient': recipient})
                return response.status, await response.json()

        with patch.object(channel_directory, 'load_directory', return_value={'platforms': {'wechat': [{'name': '张三'}]}}):
            for valid in ('WeChat:张三', '  WEIXIN:张三  '):
                status, payload = asyncio.run(call_route(valid))
                self.assertEqual(status, 200)
                self.assertEqual(payload['target'], 'wechat:name:张三')
            for invalid in ('', 'no-colon', 'email:昵称', 'telegram:妈妈', 'dingtalk:12345', 'WeChat:🌟'):
                status, payload = asyncio.run(call_route(invalid))
                self.assertEqual(status, 409, invalid)
                self.assertEqual(payload, {'error': {'code': 'SEND_RECIPIENT_UNRESOLVED'}})


if __name__ == '__main__':
    unittest.main()
