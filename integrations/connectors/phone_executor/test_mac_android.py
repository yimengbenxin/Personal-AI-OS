"""Resident and paired Mac Android executor contracts."""
import asyncio
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import threading
from types import SimpleNamespace
import unittest
from unittest import mock

import mac_android
import test_errand_safety as fixtures

CONTEXT = {'run_id': 'run', 'session_id': 'session', 'tool_call_id': 'call'}


class PairedTransport(unittest.TestCase):
    def test_phone_read_resolves_paired_device_without_requesting_mac_mutation(self):
        binding = {'device_id': 'mac-fixture'}
        body = io.BytesIO(json.dumps(binding).encode())
        with mock.patch.dict(os.environ, {'PAIOS_INTEGRATION_PORT': '19661'}), \
             mock.patch.object(mac_android.Path, 'read_text', return_value='fixture'), \
             mock.patch.object(mac_android, 'urlopen', return_value=body) as urlopen, \
             mock.patch.object(mac_android, 'channel', return_value=contextlib.nullcontext(None)), \
             mock.patch.object(mac_android, '_request', return_value={'state': 'stopped'}):
            resolved, _ = mac_android.request(CONTEXT)
        self.assertEqual(resolved, binding)
        self.assertEqual(json.loads(urlopen.call_args.args[0].data), {'_context': CONTEXT, 'read_only': True})

    def test_stopped_mac_starts_and_adb_forward_is_released(self):
        binding = {'device_id': 'mac-fixture'}
        connection = (['ssh'], 'owner@127.0.0.1', '/phone/control')
        starting = {'schema': 'paios.mac-android.v1', 'state': 'starting', 'adb_port': 5555}
        lease = mock.MagicMock()
        lease.stdout.readline.return_value = json.dumps(starting)
        lease.wait.return_value = 0
        socket = mock.MagicMock()
        socket.__enter__.return_value.getsockname.return_value = ('127.0.0.1', 32000)
        with mock.patch.object(mac_android, 'channel', return_value=contextlib.nullcontext(connection)), \
             mock.patch.object(mac_android, '_request', return_value={'state': 'running', 'adb_port': 5555}) as request, \
             mock.patch.object(mac_android.subprocess, 'Popen', return_value=lease), \
             mock.patch.object(mac_android.select, 'select', return_value=([lease.stdout], [], [])), \
             mock.patch.object(mac_android, '_run') as run, \
             mock.patch.object(mac_android.socket, 'socket', return_value=socket), \
             mock.patch.object(mac_android.time, 'sleep'):
            with mac_android.phone(binding) as serial:
                self.assertEqual(serial, '127.0.0.1:32000')
        self.assertEqual([call.args[1] for call in request.call_args_list], ['status'])
        lease.stdin.write.assert_called_once_with('release\n')
        lease.stdin.close.assert_called_once()
        lease.wait.assert_called_once_with(timeout=120)
        self.assertIn('forward', run.call_args_list[0].args[0])
        self.assertEqual(run.call_args_list[-1].args[0][1:], ['disconnect', '127.0.0.1:32000'])


class Executor(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        fixtures.CloudExecutor.setUp(self)
        self.placed, self.commands, self.mock_allowed = False, [], True
        for patch in (mock.patch.object(self.s, 'PHONE_PROVIDER', 'mac-resident'),
                      mock.patch.object(self.s, 'PHONE_SERIAL', '127.0.0.1:5555'),
                      mock.patch.object(self.s, 'SERIAL', '127.0.0.1:5555'),
                      mock.patch.object(self.s, '_online', return_value=True),
                      mock.patch('async_adbutils.adb.device', new_callable=mock.AsyncMock),
                      mock.patch('mobilerun_core_local.driver.android.portal.ensure_portal_ready', new_callable=mock.AsyncMock),
                      mock.patch.object(self.s, '_shell', side_effect=self.shell)):
            patch.start()
            self.addCleanup(patch.stop)

    def shell(self, command, *_, **__):
        self.commands.append(command)
        if command == 'settings get secure default_input_method': return 'com.mobilerun.portal/.IME'
        if command == 'getprop gsm.sim.operator.iso-country': return 'cn'
        if command == 'getprop ro.debuggable': return '1'
        if command.startswith('if [ -f '): return 'ready'
        if command.startswith('appops get '): return 'MOCK_LOCATION: allow' if self.mock_allowed else 'No operations.\nDefault mode: deny'
        if command.startswith('appops set '): self.mock_allowed = True
        if command.startswith('am start-foreground-service '): self.placed = True
        if command.startswith('am stopservice '): self.placed = False
        if command.startswith('dumpsys activity services ') and self.placed:
            return '  * ServiceRecord{abc u0 io.appium.settings/.LocationService}'
        return ''

    async def test_ten_resident_disconnects_do_not_dispatch_actions(self):
        for case in range(10):
            with self.subTest(disconnect=case), \
                 mock.patch.object(self.s, '_online', return_value=False), \
                 mock.patch.object(self.s, '_start') as start, \
                 mock.patch.object(self.s, '_errand_task', new_callable=mock.AsyncMock) as action:
                result = await self.s.phone_task(f'读取断线场景{case}', principal_id='owner', context=CONTEXT,
                    job_id=f'job-{case + 1:012x}',
                    effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
                self.assertEqual((result['status'], result['success']), ('unavailable', False))
                start.assert_not_called()
                action.assert_not_awaited()

    async def test_resident_queue_keeps_local_serial_binding(self):
        with mock.patch.object(self.s, 'SPOOL', self.dir.name), \
             mock.patch.object(self.s, '_errand_task', new_callable=mock.AsyncMock,
                               return_value={'success': True, 'answer': 'resident read'}) as work:
            await self.s._one_phone.acquire()
            try:
                started = await self.s.phone_task('读取驻场手机', principal_id='owner', context=CONTEXT,
                    effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
                self.assertEqual(started['status'], 'started')
            finally:
                self.s._one_phone.release()
            await self.s._jobs[started['job_id']]['task']
            saved = json.loads((Path(self.dir.name) / f"{started['job_id']}.done.json").read_text())
        self.assertEqual(saved['backend'], {'provider': 'mac-resident', 'device': '127.0.0.1:5555'})
        work.assert_awaited_once()

    async def test_paired_phone_reports_running_while_the_vm_boots(self):
        for finish_startup in (False, True):
            entered, gate, closed = threading.Event(), threading.Event(), threading.Event()
            agent_started = asyncio.Event()

            @contextlib.contextmanager
            def phone(binding, stop):
                entered.set()
                while not gate.wait(.01) and not stop.is_set(): pass
                try: yield '127.0.0.1:32000'
                finally: closed.set()

            async def agent(*args, **kwargs):
                agent_started.set()
                await asyncio.Event().wait()

            with self.subTest(finish_startup=finish_startup), mock.patch.object(self.s, 'PHONE_PROVIDER', 'mac-android'), \
                 mock.patch.object(self.s, 'SPOOL', self.dir.name), mock.patch.object(self.s, 'prepare_ocr', return_value=None), \
                 mock.patch.object(self.s, '_preflight'), mock.patch.object(self.s, '_ensure_cn_identity'), \
                 mock.patch.object(self.s, '_agent', agent), mock.patch.object(mac_android, 'request', return_value=(
                     {'device_id': 'mac-fixture'}, {'status': 'unavailable', 'state': 'stopped'})), \
                 mock.patch.object(mac_android, 'phone', phone):
                started = await self.s.phone_task(f'读取首页 {finish_startup}', principal_id='owner', context=CONTEXT,
                    effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
                jid = started['job_id']
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 2))
                    status = await self.s.phone_status(principal_id='owner', job_id=jid)
                    self.assertEqual(status['jobs'][0]['state'], 'running')
                    if finish_startup:
                        gate.set()
                        await asyncio.wait_for(agent_started.wait(), 2)
                        status = await self.s.phone_status(principal_id='owner', job_id=jid)
                        self.assertEqual(status['jobs'][0]['state'], 'running')
                finally:
                    await self.s.phone_cancel(principal_id='owner', **({'job_id': jid} if finish_startup else {}))
                self.assertTrue(closed.is_set())

    async def test_lease_process_exit_ends_the_errand_as_mac_unavailable(self):
        class Handler:
            cancel_run = mock.AsyncMock()
        class Lease:
            code = None
            def poll(self): return self.code
        lease, driver = Lease(), SimpleNamespace(reached=asyncio.Event(), login_required=None)
        config = SimpleNamespace(device=SimpleNamespace(), agent=SimpleNamespace(), llm_profiles={})
        run, ended = self.s._run_agent, asyncio.Event()
        async def never(_): await ended.wait()
        @contextlib.asynccontextmanager
        async def around(*args, **kwargs): yield (None, [])
        async def agent(goal, max_steps, *_, **kwargs):
            asyncio.get_running_loop().call_later(.1, setattr, lease, 'code', 255)
            return await run(goal, max_steps, None, 'fast', False, driver, False, None, None, (None, False))
        # The fixture loads server.py without registering it; _run_agent hands its own module to payment_guard.
        with mock.patch.dict('sys.modules', {self.s.__name__: self.s}), \
             mock.patch.object(self.s, 'PHONE_PROVIDER', 'mac-android'), mock.patch.object(mac_android, '_lease', lease), \
             mock.patch.object(self.s, '_errand', around), mock.patch.object(self.s, '_model_transports', around), \
             mock.patch.object(self.s, '_resolve_models', new_callable=mock.AsyncMock), mock.patch.object(self.s, 'prepare_ocr', return_value=None), \
             mock.patch.object(self.s, '_agent', agent), mock.patch.object(self.s, '_load_model'), mock.patch.object(self.s, '_bind'), \
             mock.patch.object(self.s, '_mobile_config', return_value=config), mock.patch.object(self.s, '_count_steps', new=mock.AsyncMock()), \
             mock.patch.object(self.s, '_finished', never), mock.patch.object(self.s, 'MobileAgent', return_value=SimpleNamespace(run=Handler), create=True), \
             mock.patch.object(self.s.payment_guard, 'begin_agent', new=mock.AsyncMock(return_value=(driver, None, None))), \
             mock.patch.object(self.s.step_trace, 'bind'):
            result = await asyncio.wait_for(self.s._errand_task('读取首页', 20, None, None, None, None, 'fast'), 5)
        ended.set()
        self.assertEqual((result['success'], result['error_code'], result['answer']), (False, 'PHONE_MAC_UNAVAILABLE', mac_android.DROPPED))
        Handler.cancel_run.assert_awaited_once()

    async def test_preflight_grants_and_verifies_mock_location_once_without_coordinates(self):
        self.mock_allowed = False
        async def work(*args, **kwargs):
            self.assertTrue(self.mock_allowed, 'permission must be ready before the model starts')
            return {'success': True, 'answer': 'ok', 'steps': 1}
        with mock.patch.object(self.s, '_agent', side_effect=work):
            for _ in range(2):
                result = await self.s.phone_task('读取首页', principal_id='owner', context=CONTEXT,
                    effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
                self.assertTrue(result['success'])
        grant = 'appops set io.appium.settings android:mock_location allow'
        read = 'appops get io.appium.settings android:mock_location'
        self.assertEqual(self.commands.count(grant), 1)
        self.assertEqual(self.commands.count(read), 3, 'initial check, grant verification, idempotent check')
        self.assertFalse(any(c.startswith('am start-foreground-service ') for c in self.commands))

    def test_preflight_limits_permission_repair_to_debuggable_or_rooted_mac_device(self):
        for provider, debuggable, uid, granted in (
                ('mac-resident', '1', '2000', True), ('mac-resident', '0', '0', True),
                ('mac-resident', '0', '2000', False), ('agentbay', '1', '0', False)):
            with self.subTest(provider=provider, debuggable=debuggable, uid=uid):
                self.mock_allowed, self.commands = False, []
                probes = []
                def shell(command, *args, **kwargs):
                    if command in ('getprop ro.debuggable', 'id -u'):
                        probes.append(command)
                        return debuggable if command == 'getprop ro.debuggable' else uid
                    return self.shell(command, *args, **kwargs)
                with mock.patch.object(self.s, 'PHONE_PROVIDER', provider), mock.patch.object(self.s, '_shell', shell):
                    self.s._preflight(threading.Event())
                self.assertEqual(self.mock_allowed, granted)
                if provider == 'agentbay': self.assertEqual(probes, [])

    async def test_preflight_stops_before_model_when_grant_fails_or_does_not_take_effect(self):
        for failure in ('denied', 'unchanged'):
            with self.subTest(failure=failure):
                self.mock_allowed = False
                def shell(command, *args, **kwargs):
                    if command.startswith('appops set '):
                        if failure == 'denied': raise RuntimeError('MANAGE_APP_OPS_MODES')
                        return ''
                    return self.shell(command, *args, **kwargs)
                with mock.patch.object(self.s, '_shell', shell), mock.patch.object(self.s, '_agent', new_callable=mock.AsyncMock) as agent:
                    result = await self.s.phone_task('读取首页', principal_id='owner', context=CONTEXT,
                        effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
                self.assertFalse(result['success'])
                agent.assert_not_awaited()

    async def test_app_launch_waits_for_ui_root_without_relaunch_and_passes_location_to_model(self):
        from mobilerun_core_local.driver.base import DeviceDisconnectedError
        missing = DeviceDisconnectedError('stage=tree: No active UI root; device elapsed=1 ms')
        tree = '<hierarchy><node package="com.aliyun.tongyi" text="生活帮手"/></hierarchy>'.encode()
        for latitude, longitude in ((30.2420, 120.1485), (None, None)):
            self.commands.clear()
            with mock.patch.object(self.s, '_driver', new_callable=mock.AsyncMock) as driver, \
                 mock.patch.object(self.s, '_observation', side_effect=[missing, missing, tree]) as observation, \
                 mock.patch.object(self.s.asyncio, 'sleep', new_callable=mock.AsyncMock), \
                 mock.patch.object(self.s, '_agent', new_callable=mock.AsyncMock,
                                   return_value={'success': True, 'answer': 'ok', 'steps': 1}) as agent:
                result = await self.s.phone_task('查附近外卖，只查询', app='千问',
                    latitude=latitude, longitude=longitude, principal_id='owner', context=CONTEXT,
                    effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
            self.assertTrue(result['success'])
            self.assertEqual(observation.call_count, 3)
            driver.return_value.start_app.assert_awaited_once_with('com.aliyun.tongyi')
            self.assertEqual(self.commands.count('am force-stop com.aliyun.tongyi'), 1)
            goal = agent.call_args.args[0]
            self.assertIn('查附近外卖，只查询', goal)
            if latitude is None:
                self.assertNotIn('WGS-84', goal)
            else:
                self.assertIn('WGS-84：纬度 30.242000，经度 120.148500', goal)

    async def test_launch_ui_wait_is_bounded_and_does_not_hide_transport_errors_or_login(self):
        from mobilerun_core_local.driver.base import DeviceDisconnectedError
        for message in ('No active UI root; device elapsed=1 ms', 'helper exit=1'):
            with self.subTest(error=message):
                clock = mock.Mock(wraps=self.s.time)
                clock.monotonic.side_effect = [0, 31]
                with mock.patch.object(self.s, 'time', clock), \
                     mock.patch.object(self.s, '_observation', side_effect=DeviceDisconnectedError(message)) as observation:
                    with self.assertRaisesRegex(DeviceDisconnectedError, message):
                        await self.s._launched_app_tree()
                observation.assert_called_once_with('tree')
        tree = '<hierarchy><node package="com.aliyun.tongyi" text="手机号登录"/></hierarchy>'.encode()
        with mock.patch.object(self.s, '_driver', new_callable=mock.AsyncMock), \
             mock.patch.object(self.s, '_observation', return_value=tree), \
             mock.patch.object(self.s.asyncio, 'sleep', new_callable=mock.AsyncMock), \
             mock.patch.object(self.s, '_agent', new_callable=mock.AsyncMock) as agent:
            result = await self.s.phone_task('查附近外卖', app='千问', principal_id='owner', context=CONTEXT,
                effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
        self.assertEqual(result['status'], 'APP_LOGIN_REQUIRED')
        agent.assert_not_awaited()

    async def test_agentbay_app_launch_keeps_existing_observation_path(self):
        tree = '<hierarchy><node package="com.aliyun.tongyi" text="生活帮手"/></hierarchy>'.encode()
        with mock.patch.object(self.s, 'PHONE_PROVIDER', 'agentbay'), \
             mock.patch.object(self.s, '_driver', new_callable=mock.AsyncMock), \
             mock.patch.object(self.s, '_observation', return_value=tree) as observation, \
             mock.patch.object(self.s, '_launched_app_tree', new_callable=mock.AsyncMock) as wait, \
             mock.patch.object(self.s.asyncio, 'sleep', new_callable=mock.AsyncMock) as sleep, \
             mock.patch.object(self.s, '_agent', new_callable=mock.AsyncMock,
                               return_value={'success': True, 'answer': 'ok', 'steps': 1}):
            result = await self.s.phone_task('读取首页', app='千问', principal_id='owner',
                effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
        self.assertTrue(result['success'])
        observation.assert_called_once_with('tree')
        wait.assert_not_awaited()
        sleep.assert_any_await(2)


class DeploymentTimeZone(unittest.TestCase):
    def test_simulator_clock_uses_deployment_zone(self):
        server = fixtures.server
        for zone in ('America/Los_Angeles', 'UTC', 'Asia/Taipei'):
            with self.subTest(zone=zone), mock.patch.dict(server.os.environ, {'PAIOS_TIME_ZONE': zone}), \
                    mock.patch.object(server, '_shell', return_value='us') as shell:
                server._ensure_cn_identity()
                self.assertTrue(shell.call_args_list[1].args[0].endswith('alarm 3 s16 ' + zone))


class ResidentExecutor(unittest.IsolatedAsyncioTestCase):
    async def test_resident_status_uses_local_adb_without_paired_mac_or_cloud(self):
        server = fixtures.server
        with mock.patch.object(server, "PHONE_PROVIDER", "mac-resident"), \
             mock.patch.object(server, "PHONE_SERIAL", "127.0.0.1:5555"), \
             mock.patch.object(server, "SPOOL", None), \
             mock.patch.object(server, "_online", return_value=True) as online:
            result = await server.phone_status(principal_id="owner")
        self.assertEqual((result["provider"], result["status"]), ("mac-resident", "ready"))
        online.assert_called_once()

    async def test_resident_status_connects_only_its_explicit_serial_when_adb_is_fresh(self):
        server = fixtures.server
        replies = [subprocess.CompletedProcess([], 1, "", "offline"),
                   subprocess.CompletedProcess([], 0, "connected", ""),
                   subprocess.CompletedProcess([], 0, "device", "")]
        with mock.patch.object(server, "PHONE_PROVIDER", "mac-resident"), \
             mock.patch.object(server, "PHONE_SERIAL", "127.0.0.1:5555"), \
             mock.patch.object(server, "SERIAL", "127.0.0.1:5555"), \
             mock.patch.object(server, "SPOOL", None), \
             mock.patch.object(server.subprocess, "run", side_effect=replies) as run:
            result = await server.phone_status(principal_id="owner")
        self.assertEqual(result["status"], "ready")
        self.assertEqual([call.args[0] for call in run.call_args_list], [
            [server.ADB, "-s", "127.0.0.1:5555", "get-state"],
            [server.ADB, "connect", "127.0.0.1:5555"],
            [server.ADB, "-s", "127.0.0.1:5555", "get-state"]])


    async def test_remote_task_keeps_the_paired_mac_through_the_background_job(self):
        server = self.s
        binding = {'device_id': 'mac-fixture'}
        with mock.patch.object(server, 'PHONE_PROVIDER', 'mac-android'), \
             mock.patch.object(server, 'SPOOL', self.dir.name), \
             mock.patch.object(mac_android, 'request', return_value=(binding, {'status': 'unavailable', 'state': 'stopped'})) as resolve, \
             mock.patch.object(server, '_errand_task', new_callable=mock.AsyncMock,
                               return_value={'success': True, 'answer': 'done'}) as work:
            result = await server.phone_task('读取首页', principal_id='owner', context=CONTEXT,
                effect={'kind': 'read', 'task_type': 'read_app', 'requested': True})
            await server._jobs[result['job_id']]['task']
            record = json.loads((Path(self.dir.name) / (result['job_id'] + '.done.json')).read_text())
        resolve.assert_called_once_with(CONTEXT)
        self.assertEqual(record['backend'], {'provider': 'mac-android', 'device': 'mac-fixture'})
        self.assertEqual(work.await_args.kwargs['mac_binding'], binding)

    async def test_remote_control_link_opens_the_paired_mac_app(self):
        server = self.s
        with mock.patch.object(server, 'PHONE_PROVIDER', 'mac-android'), \
             mock.patch.object(server, 'SPOOL', None), \
             mock.patch.object(mac_android, 'request', return_value=(
                 {'device_id': 'mac-fixture'}, {'provider': 'mac-android', 'status': 'unavailable', 'state': 'stopped'})):
            result = await server.phone_control_link(principal_id='owner', context=CONTEXT)
        self.assertEqual(result['view_url'], 'yimi-phone://open')

    async def test_remote_transport_opens_after_the_phone_lock_and_closes_on_stop(self):
        server = self.s
        connection = mock.MagicMock()
        connection.__enter__.return_value = '127.0.0.1:32000'
        with mock.patch.object(server, 'PHONE_PROVIDER', 'mac-android'), \
             mock.patch.object(server, '_device_lock_path', return_value=Path(self.dir.name) / 'phone.lock'), \
             mock.patch.object(mac_android, 'phone', return_value=connection), \
             mock.patch.object(server, '_Observations'):
            async with server._device_lease({'device_id': 'mac-fixture'}):
                self.assertEqual(server.SERIAL, '127.0.0.1:32000')
            connection.__exit__.assert_called_once()

    def setUp(self):
        fixtures.CloudExecutor.setUp(self)


if __name__ == '__main__':
    unittest.main()
