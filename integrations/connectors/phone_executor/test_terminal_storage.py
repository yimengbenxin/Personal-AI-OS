"""Publication faults retain completion without executing the device twice."""
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import server

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from capability.packages.phone.server import receipts, routes


class TerminalStorage(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.spool = Path(self.folder.name)
        self.jid = "job-0123456789ab"
        self.task = dict(goal="fixture read", app="千问", tier="fast", payment_intent=None)
        self.job = dict(principal_id="owner", goal=self.task["goal"], app="千问", tier="fast",
                        state="running", title="fixture", since=server.time.time(),
                        started_at=server._now(), step=1, max_steps=2, written=0)
        server._jobs.clear()
        server._jobs[self.jid] = self.job
        self.addCleanup(server._jobs.clear)
        provider = mock.patch.object(server, "PHONE_PROVIDER", "")
        provider.start()
        self.addCleanup(provider.stop)
        patch = mock.patch.object(server, "SPOOL", self.folder.name)
        patch.start()
        self.addCleanup(patch.stop)
        server._write_running(self.jid, force=True)

    async def complete(self):
        with mock.patch.object(server, "_errand_task", new=mock.AsyncMock(
                return_value=dict(success=True, answer="fixture completed"))) as device:
            await server._job(self.jid, self.task)
        device.assert_awaited_once()

    async def test_failure_before_rename_retains_frozen_result_and_retries_storage_only(self):
        real_replace = server.os.replace
        def replace(source, target):
            if str(target).endswith(".done.json"):
                raise OSError("fixture storage unavailable")
            return real_replace(source, target)
        with mock.patch.object(server.os, "replace", side_effect=replace):
            await self.complete()
            self.assertIs(server._jobs[self.jid], self.job)
            self.assertEqual(self.job["state"], "finishing")
            terminal = json.loads(json.dumps(self.job["terminal"]))
            server._request_stop(self.jid, self.job)
            before = (self.spool / f"{self.jid}.running.json").read_text()
            server._write_running(self.jid, force=True)
            self.assertEqual((self.spool / f"{self.jid}.running.json").read_text(), before)
            status = await server.phone_status(principal_id="owner")
            self.assertEqual(status["jobs"][0]["storage_error"], "ERRAND_TERMINAL_STORAGE_FAILED")
            with mock.patch.object(server, "PHONE_PROVIDER", "agentbay"), mock.patch.object(server, "_start") as start:
                retry = await server.phone_task("fixture read", app="千问", principal_id="owner", repeat=True,
                    effect=dict(kind="read", task_type="read", requested=True))
            start.assert_not_called()
            self.assertEqual(retry["status"], "retryable")
        with mock.patch.object(server, "_errand_task", new=mock.AsyncMock()) as device:
            server._flush_finishing()
        device.assert_not_called()
        self.assertNotIn(self.jid, server._jobs)
        self.assertEqual(json.loads((self.spool / f"{self.jid}.done.json").read_text()), terminal)
        self.assertFalse((self.spool / f"{self.jid}.running.json").exists())

    async def test_post_rename_failure_and_gateway_move_never_republish_or_overwrite(self):
        real_fsync = server.os.fsync
        calls = 0
        def fsync(fd):
            nonlocal calls
            calls += 1
            if calls >= 2:
                raise OSError("fixture directory sync failed")
            return real_fsync(fd)
        with mock.patch.object(server.os, "fsync", side_effect=fsync):
            await self.complete()
            status = await server.phone_status(principal_id="owner")
            self.assertEqual(status["jobs"][0]["state"], "finishing")
            self.assertEqual(status["jobs"][0]["storage_error"], "ERRAND_TERMINAL_STORAGE_FAILED")
        self.assertEqual(self.job["state"], "finishing")
        source = self.spool / f"{self.jid}.done.json"
        delivered = source.with_name(f"{self.jid}.delivered.json")
        source.rename(delivered)
        original = delivered.read_text()
        server._flush_finishing()
        self.assertEqual(delivered.read_text(), original)
        self.assertFalse(source.exists())
        self.assertNotIn(self.jid, server._jobs)
        server._spool(self.jid, self.job["terminal"], "running")
        server._recover_interrupted()
        self.assertEqual(delivered.read_text(), original)
        self.assertFalse(source.exists())

    async def test_orphan_running_is_unresolved_and_never_permits_repeat(self):
        server._jobs.clear()
        with self.assertRaisesRegex(ValueError, "ERRAND_RUNNING_UNRESOLVED"):
            await server.phone_status(principal_id="owner")
        with mock.patch.object(server, "PHONE_PROVIDER", "agentbay"), mock.patch.object(server, "_start") as start:
            result = await server.phone_task("fixture read", app="千问", principal_id="owner", repeat=True,
                effect=dict(kind="read", task_type="read", requested=True))
        start.assert_not_called()
        self.assertEqual(result["status"], "retryable")

    async def test_storage_retry_recreates_a_disappeared_spool_directory(self):
        with mock.patch.object(server.os, "replace", side_effect=OSError("fixture unavailable")):
            await self.complete()
        shutil.rmtree(self.spool)
        with mock.patch.object(server, "_errand_task", new=mock.AsyncMock()) as device:
            server._flush_finishing()
        device.assert_not_called()
        self.assertTrue((self.spool / f"{self.jid}.done.json").exists())
        self.assertNotIn(self.jid, server._jobs)

    async def test_route_learning_follows_durable_receipt_without_changing_task_on_route_storage_failure(self):
        data = self.spool / 'phone-data'
        session = routes.RouteSession(data, 'com.aliyun.tongyi', 'purchase_errand')
        page = {'package': 'com.aliyun.tongyi', 'exact': ['导航'], 'indexed': {'1': '导航'}}
        calls = [{'name': 'click', 'parameters': {'index': 1, 'expect': {'before': page, 'after': page}}}]
        session.record(calls, {'com.aliyun.tongyi': '1'}, 1, 'completed')
        self.job.update(_route=session, task_type='purchase_errand')
        real_replace = server.os.replace
        def refuse(filename):
            def replace(source, target):
                if Path(target).name == filename:
                    raise OSError('fixture storage unavailable')
                return real_replace(source, target)
            return replace
        with mock.patch.object(server, '_receipt_stamp', receipts.stamp), \
             mock.patch.object(session, 'finish', wraps=session.finish) as learn, \
             mock.patch.object(server, '_errand_task', mock.AsyncMock(return_value={
                 'success': True, 'answer': 'fixture verified purchase', 'payment_outcome': 'paid'})) as device:
            with mock.patch.object(server.os, 'replace', side_effect=refuse(f'{self.jid}.done.json')):
                await server._job(self.jid, self.task)
            learn.assert_not_called()
            self.assertFalse((data / 'routes.json').exists())
            self.assertNotIn('"expect"', (self.spool / f'{self.jid}.running.json').read_text())
            with mock.patch.object(server.os, 'replace', side_effect=refuse('routes.json')):
                server._flush_finishing()
            terminal = (self.spool / f'{self.jid}.done.json').read_bytes()
            receipt = json.loads(terminal)['capability_receipt']
            self.assertEqual(receipt['status']['state'], 'succeeded')
            self.assertEqual(receipt['effects'][0]['verification'], 'verified')
            self.assertFalse((data / 'routes.json').exists())
            self.assertNotIn(self.jid, server._jobs)
            server._flush_finishing()
            server._flush_finishing()
            learn.assert_called_once()
        device.assert_awaited_once()
        self.assertEqual((self.spool / f'{self.jid}.done.json').read_bytes(), terminal)
        self.assertNotIn('"expect"', terminal.decode())
        self.assertFalse(routes.RouteSession(data, 'com.aliyun.tongyi', 'purchase_errand').suggest({'com.aliyun.tongyi': '1'}))
        with mock.patch.object(server, 'PHONE_PROVIDER', 'agentbay'), mock.patch.object(server, '_start') as start:
            repeated = await server.phone_task(self.task['goal'], app='千问', principal_id='owner',
                job_id=self.jid, repeat=True, effect=dict(kind='external', task_type='purchase_errand', requested=True))
        self.assertEqual(repeated['status'], 'duplicate')
        start.assert_not_called()
