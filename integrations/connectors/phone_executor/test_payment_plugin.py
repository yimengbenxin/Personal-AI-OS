"""Phone capability lineage and retired direct admission; no phone or network.
Run ci/install.sh executor first, then use the executor interpreter:
python -I test_payment_plugin.py. PAIOS_NATIVE_SOURCE_TEST_ROOT can select a composed source.
"""
import asyncio
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, os.environ.get("PAIOS_NATIVE_SOURCE_TEST_ROOT", str(ROOT / ".scratch/hermes-source")))
from integrations.hermes import yimi_call_context

SOURCE = ROOT / "integrations/hermes/personal_aios/__init__.py"
SPEC = importlib.util.spec_from_file_location("payment_plugin_test", SOURCE,
                                            submodule_search_locations=[str(SOURCE.parent)])
plugin = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = plugin
SPEC.loader.exec_module(plugin)
model_transport = importlib.import_module('payment_plugin_test.model_transport')
skill_registry = importlib.import_module('payment_plugin_test.skill_registry')
spillover = importlib.import_module('payment_plugin_test.spillover')
effects_module = importlib.import_module('payment_plugin_test.effects')
NAMES = ("phone_task", "mcp__phone__phone_task")


class PaymentPlugin(unittest.TestCase):
    def setUp(self):
        public_ids = {'session_id': 'session-host', 'task_id': 'task-owner',
                      'turn_id': 'turn-owner', 'tool_call_id': 'tool-owner', 'api_request_id': 'request-owner'}
        native_context = {'run_id': 'trusted-run', 'session_id': 'session-host', 'tool_call_id': 'tool-owner'}
        current_call = mock.patch.object(yimi_call_context, 'current_call', return_value=public_ids)
        current_call.start()
        self.addCleanup(current_call.stop)
        self.provider = SimpleNamespace(owner_mac_enabled=False, capability_enabled=lambda _: False,
            get_tool_schemas=lambda: [], _gateway_request=lambda *_: {'context': native_context},
            _request=mock.Mock())
        hooks, gates = {}, []
        sections = mock.Mock()
        ctx = SimpleNamespace(register_terminal_environment_provider=lambda _: None,
                              register_memory_provider=lambda _: None,
                              register_hook=lambda name, hook: hooks.__setitem__(name, hook),
                              register_system_prompt_section=sections)
        with mock.patch.object(plugin, "PersonalAIOSProvider", return_value=self.provider), \
                mock.patch.object(plugin, "cron", SimpleNamespace(register=lambda *_: None)), \
                mock.patch.object(plugin, "kanban", SimpleNamespace(register=lambda *_: None)), \
                mock.patch.object(plugin, "self_tools", SimpleNamespace(register=lambda *_: None)), \
                mock.patch.object(model_transport, "register_source", lambda: None), \
                mock.patch.object(skill_registry, "register", lambda _: None), \
                mock.patch.object(spillover, "register", lambda *_: None), \
                mock.patch.object(effects_module, "register", lambda *_: None), \
                mock.patch.object(effects_module, "check_effect", lambda *_: None), \
                mock.patch.object(effects_module, "register_execution_gate", lambda _ctx, gate: gates.append(gate)), \
                mock.patch.dict("os.environ", {"PAIOS_WORKSHOP_HOST": ""}):
            plugin.register(ctx)
        reporting = [call for call in sections.call_args_list if call.args[0] == 'personal-aios.reporting']
        self.assertEqual(len(reporting), 1)
        content = reporting[0].args[1]
        self.assertIn('只报告记录支持的事实', content)
        self.assertLessEqual(len(content), reporting[0].kwargs['max_chars'])
        # This matrix tests payment/source directives; Hermes tests exercise the real dispatch middleware.
        self.hook = gates[0]
        check_effect_patch = mock.patch.object(effects_module, "check_effect", lambda *_: None)
        check_effect_patch.start()
        self.addCleanup(check_effect_patch.stop)

    def call(self, name, args):
        return self.hook(name, args, session_id="session-host", run_id="forged-kwargs")

    def test_retired_direct_phone_calls_are_blocked(self):
        for name in (*NAMES, "phone_start", "mcp__phone__phone_restore_apps", "phone_save_apps", "mcp__phone__phone_close"):
            with self.subTest(name=name):
                self.assertEqual(self.call(name, {"payment_intent": "pi-order"}), {
                    "action": "block", "message": "旧手机直连已停用，请使用 phone 能力包。"})
        self.provider._request.assert_not_called()

    def test_capacity_409_codes_remain_distinct_in_model_tool_results(self):
        provider = plugin.PersonalAIOSProvider.__new__(plugin.PersonalAIOSProvider)
        provider._gateway_request = mock.Mock(return_value={'context': {
            'run_id': 'trusted-run', 'session_id': 'session-host', 'tool_call_id': 'tool-owner'}})
        for code in ("PAYMENT_CHECKPOINT_ACTIVE", "APPROVAL_BUSY"):
            with self.subTest(code=code):
                error = HTTPError("http://127.0.0.1/fixture", 409, "capacity", {},
                                  io.BytesIO(json.dumps({"error_code": code}).encode()))
                provider._request = mock.Mock(side_effect=error)
                result = json.loads(provider.handle_tool_call("paios_payment", {"action": "request"}, run_id="trusted-run"))
                self.assertEqual(result, {"status": "rejected", "error_code": code, "http_status": 409, "success": False, "error": code})
                provider._request.assert_called_once()


class PhonePackageLineage(unittest.IsolatedAsyncioTestCase):
    async def test_cloud_operations_persist_admitted_lineage(self):
        self.enterContext(mock.patch.object(sys, 'path', [str(ROOT / 'integrations/connectors/phone_executor'), *sys.path]))
        executor = importlib.import_module('server')
        self.enterContext(mock.patch.multiple(executor, _receipt_stamp=executor._receipt_stamp,
            _payment_check=executor._payment_check, _before_phone_operation=executor._before_phone_operation))
        from capability.packages.phone.server import host

        async def waiting(*_):
            await asyncio.Event().wait()

        for name in ('phone_start', 'phone_restore_apps', 'phone_save_apps', 'phone_close'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as spool, \
                 mock.patch.dict(sys.modules, {'agentbay_phone': SimpleNamespace(APP_PACKAGES={'com.taobao.taobao'})}), \
                 mock.patch.object(host.executor, 'SPOOL', spool), mock.patch.object(host.executor, '_jobs', {}), \
                 mock.patch.object(host.executor, 'PHONE_PROVIDER', 'agentbay'), \
                 mock.patch.object(host.executor, '_login_lease', None), \
                 mock.patch.object(host.executor, '_login_phone', None if name == 'phone_start' else object()), \
                 mock.patch.object(host.executor, '_job', side_effect=waiting):
                args = {'principal_id': 'owner', 'job_id': 'job-0123456789ab',
                        'origin_processed_event_id': 'd:owner', 'self_check_of': 'job-original:0'}
                if name in ('phone_restore_apps', 'phone_save_apps'):
                    args['apps'] = ['淘宝']
                result = (await getattr(host, name)(**args)).structuredContent
                self.assertEqual(result['job']['id'], args['job_id'])
                record = json.loads(Path(spool, args['job_id'] + '.running.json').read_text())
                for key in ('principal_id', 'origin_processed_event_id', 'self_check_of'):
                    self.assertEqual(record[key], args[key])
                task = host.executor._jobs[args['job_id']]['task']
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


if __name__ == "__main__":
    unittest.main()
