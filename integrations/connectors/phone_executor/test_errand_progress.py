"""Errand progress marker and cancel-by-marker; no phone, agent or adb involved.
Run with the executor's interpreter: .venv/bin/python -I test_errand_progress.py"""
import asyncio
import json
import os
import re
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402

KEYS = {"principal_id", "job_id", "task", "title", "app", "tier", "state", "started_at", "step", "max_steps",
        "phone_started_at", "payment_owner", "backend", "task_type", "deadline_at", "executor_lease"}


class Progress(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.spool = Path(self.dir.name)
        identity = f'progress-{os.getpid()}'
        for patch in (mock.patch.object(server, "SPOOL", str(self.spool)), mock.patch.object(server, 'PHONE_SERIAL', identity),
                      mock.patch.object(server, '_device_lock_path', lambda: str(self.spool / 'phone.lock')),
                      mock.patch.object(server, "_online", lambda *_: True)):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self.dir.cleanup)
        self.addCleanup(server._jobs.clear)

    async def test_phone_tool_contract_requires_typed_effect(self):
        schema = next(tool.inputSchema for tool in await server.mcp.list_tools() if tool.name == "phone_task")
        self.assertIn("effect", schema["required"])
        self.assertEqual(schema["properties"]["effect"]["type"], "object")
        rejected = await server.phone_task("读取首页", principal_id="owner", effect=None)
        self.assertEqual(rejected["error_code"], "EFFECT_CLASSIFICATION_REQUIRED")

    def marker(self, job_id):
        return json.loads((self.spool / f"{job_id}.running.json").read_text())

    async def start(self, fake, **kw):
        patch = mock.patch.object(server, "_errand_task", fake)  # the job task runs after phone_task returns
        patch.start()
        self.addCleanup(patch.stop)
        res = await server.phone_task("在千问里点一杯香柠养乐多\n第二行", app="千问", **kw, principal_id=kw.pop("principal_id", "owner"), effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
        return res["job_id"]

    async def test_principal_survives_creation_progress_and_completion(self):
        gate = asyncio.Event()
        async def fake(**_):
            await gate.wait()
            return {"success": True, "answer": "owned result"}
        with mock.patch.object(server, "_errand_task", fake):
            a = await server.phone_task("same private task", app="千问", principal_id="owner-a", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
            b = await server.phone_task("same private task", app="千问", principal_id="owner-b", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
            self.assertNotEqual(a["job_id"], b["job_id"], "dedup is principal scoped")
            for job, owner in ((a, "owner-a"), (b, "owner-b")):
                self.assertEqual(self.marker(job["job_id"])["principal_id"], owner)
            tasks = [server._jobs[job["job_id"]]["task"] for job in (a, b)]
            gate.set()
            await asyncio.gather(*tasks)
            for job, owner in ((a, "owner-a"), (b, "owner-b")):
                result = json.loads((self.spool / f"{job['job_id']}.done.json").read_text())
                self.assertEqual(result["principal_id"], owner)
                self.assertNotIn("origin_processed_event_id", result)
            self.assertEqual((await server.phone_task("same private task", app="千问", principal_id="owner-a", effect={"kind": "external", "task_type": "purchase_errand", "requested": True}))["job_id"], a["job_id"])
        with self.assertRaisesRegex(ValueError, "ERRAND_PRINCIPAL_REQUIRED"):
            await server.phone_task("unowned task", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})

    async def test_active_index_tracks_dispatched_jobs_and_retires_on_completion(self):
        gate = asyncio.Event()
        async def fake(**_):
            await gate.wait()
            return {"success": True, "answer": "ok"}
        job_id = await self.start(fake)
        active = self.spool / "active" / f"{job_id}.running.json"
        marker = json.loads(active.read_text())
        self.assertEqual([item.name for item in active.parent.iterdir()], [active.name])
        self.assertEqual(marker["job_id"], job_id)
        self.assertAlmostEqual((datetime.fromisoformat(marker["deadline_at"]) -
                                datetime.fromisoformat(marker["started_at"])).total_seconds(), server.TASK_TIMEOUT_S)
        server._jobs[job_id]["state"] = "running"
        server._write_running(job_id, force=True)
        self.assertEqual(json.loads(active.read_text())["state"], "running")
        gate.set()
        await server._jobs[job_id]["task"]
        self.assertFalse(active.exists())
        self.assertTrue(json.loads((self.spool / f"{job_id}.done.json").read_text())["watchdog_indexed"])

    async def test_task_without_app_publishes_gateway_readable_progress(self):
        gate = asyncio.Event()
        async def fake(**_):
            await gate.wait()
            return {"success": True, "answer": "done"}
        with mock.patch.object(server, "_errand_task", fake):
            started = await server.phone_task("读取首页", principal_id="owner",
                effect={"kind": "read", "task_type": "read_app", "requested": True})
            jid = started["job_id"]
            try:
                self.assertIsInstance(self.marker(jid)["app"], str)
            finally:
                gate.set()
                await server._jobs[jid]["task"]
            self.assertIsInstance(json.loads((self.spool / f"{jid}.done.json").read_text())["app"], str)

    async def test_job_is_not_dispatched_if_active_index_cannot_be_published(self):
        fake = mock.AsyncMock(return_value={"success": True, "answer": "ok"})
        with mock.patch.object(server.os, "symlink", side_effect=OSError("index unavailable")):
            with self.assertRaisesRegex(OSError, "index unavailable"):
                await self.start(fake)
        fake.assert_not_awaited()
        self.assertEqual(server._jobs, {})
        self.assertEqual(list(self.spool.glob("*.running.json")), [])

    async def test_failed_payment_lineage_read_leaves_no_job_lease(self):
        fake = mock.AsyncMock(return_value={"success": True, "answer": "ok"})
        with mock.patch.object(server.payment_lineage, "capture", side_effect=OSError("spool unavailable")):
            with self.assertRaisesRegex(OSError, "spool unavailable"):
                await self.start(fake)
        fake.assert_not_awaited()
        self.assertEqual(list((self.spool / ".executor-leases").glob("*")), [])

    async def test_another_executor_does_not_interrupt_a_live_job(self):
        gate = asyncio.Event()
        async def fake(**_):
            await gate.wait()
            return {"success": True, "answer": "ok"}
        job_id = await self.start(fake)
        pid = os.fork()
        if pid == 0:
            try:
                lease = server._jobs[job_id].get("lease_fd")
                if lease is not None:
                    os.close(lease)
                server._jobs.clear()
                server._recover_interrupted()
            except Exception:
                os._exit(1)
            os._exit(0)
        _, status = os.waitpid(pid, 0)
        try:
            self.assertEqual(status, 0)
            self.assertTrue((self.spool / f"{job_id}.running.json").exists())
            self.assertFalse((self.spool / f"{job_id}.done.json").exists())
        finally:
            gate.set()
            await server._jobs[job_id]["task"]

    async def test_restart_reports_a_durable_preparation_before_active_index_creation(self):
        fake = mock.AsyncMock(return_value={"success": True, "answer": "ok"})
        with mock.patch.object(server.os, "symlink", side_effect=SystemExit("synthetic crash")):
            with self.assertRaisesRegex(SystemExit, "synthetic crash"):
                await self.start(fake, job_id="job-0123456789ab")
        os.close(server._jobs.pop("job-0123456789ab")["lease_fd"])
        fake.assert_not_awaited()
        server._recover_interrupted()
        result = json.loads((self.spool / "job-0123456789ab.done.json").read_text())
        self.assertEqual((result["terminal_reason"], result["interruption_reason"]), ("interrupted", "executor_restart"))
        self.assertTrue(result["watchdog_indexed"])

    async def test_deadline_remains_visible_during_result_verification(self):
        verifying, finish = asyncio.Event(), asyncio.Event()
        driver = SimpleNamespace(reached=asyncio.Event(), login_required=None)
        config = SimpleNamespace(device=SimpleNamespace(), agent=SimpleNamespace())
        async def verify(*_):
            verifying.set()
            await finish.wait()
            return {"success": True, "answer": "verified"}
        async def fake(**_):
            with mock.patch.object(server, "_load_model"), mock.patch.object(server, "_mobile_config", return_value=config), \
                 mock.patch.object(server, "_bind"), mock.patch.object(server.step_trace, "bind"), mock.patch.object(server, "MobileAgent", create=True), \
                 mock.patch.object(server, "_count_steps", new=mock.AsyncMock()), \
                 mock.patch.object(server, "_finished", new=mock.AsyncMock(return_value=SimpleNamespace(success=True, reason="done", steps=1))), \
                 mock.patch.object(server.payment_guard, "begin_agent", new=mock.AsyncMock(return_value=(driver, None, None))), \
                 mock.patch.object(server.payment_guard, "finish_agent", new=verify):
                return await server._run_agent("read", 1, None, "fast", False, driver, False, None, None, (None, False))
        job_id = await self.start(fake)
        deadline = self.marker(job_id)["deadline_at"]
        task = server._jobs[job_id]["task"]
        ready = asyncio.create_task(verifying.wait())
        done, _ = await asyncio.wait({ready, task}, return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            ready.cancel()
            self.fail(json.loads((self.spool / f"{job_id}.done.json").read_text())["answer"])
        try:
            status = (await server.phone_status(principal_id="owner", job_id=job_id))["jobs"][0]
            self.assertEqual(status["deadline_at"], deadline)
        finally:
            finish.set()
            await task

    async def test_payment_checkpoint_extends_the_watchdog_deadline(self):
        import payment_checkpoint
        entered, finish = asyncio.Event(), asyncio.Event()
        config = payment_checkpoint.CheckpointConfig(card_ttl_s=3, max_recards=1, phase_extra_s=2, cancel_timeout_s=4)
        class Checkpoint:
            def __init__(self, *_): pass
            async def run(self, *_):
                entered.set()
                await finish.wait()
                return {"success": True, "answer": "verified"}
        async def fake(**_):
            return await server._checkpoint_payment(SimpleNamespace(inner=object(), payment_intent="pi-test"), object(), "千问")
        with mock.patch.object(payment_checkpoint.CheckpointConfig, "from_env", return_value=config), \
             mock.patch.object(payment_checkpoint.PaymentHTTPClient, "from_env", return_value=object()), \
             mock.patch.object(payment_checkpoint, "PaymentCheckpoint", Checkpoint):
            job_id = await self.start(fake, payment_intent="pi-test")
            before = datetime.fromisoformat(self.marker(job_id)["deadline_at"])
            task = server._jobs[job_id]["task"]
            await entered.wait()
            try:
                during = datetime.fromisoformat(self.marker(job_id)["deadline_at"])
                self.assertEqual((during - before).total_seconds(), 12)
            finally:
                finish.set()
                await task

    async def test_server_lineage_survives_running_done_and_restart(self):
        origin = "pe-owner-request"
        for recovered in (False, True):
            with self.subTest(recovered=recovered):
                gate = asyncio.Event()
                async def fake(**args):
                    self.assertNotIn("origin_processed_event_id", args)
                    self.assertNotIn("job_id", args)
                    await gate.wait()
                    return {"success": True, "answer": "ok"}
                job_id = "job-0123456789ab" if recovered else "job-abcdef012345"
                actual = await self.start(fake, job_id=job_id, origin_processed_event_id=origin, repeat=True)
                self.assertEqual(actual, job_id)
                self.assertEqual(self.marker(job_id)["origin_processed_event_id"], origin)
                server._jobs[job_id]["state"] = "running"
                server._write_running(job_id, force=True)
                self.assertEqual(self.marker(job_id)["origin_processed_event_id"], origin)
                task = server._jobs[job_id]["task"]
                if recovered:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    os.close(server._jobs.pop(job_id)["lease_fd"])
                    server._recover_interrupted()
                else:
                    gate.set()
                    await task
                done = json.loads((self.spool / f"{job_id}.done.json").read_text())
                self.assertEqual(done["origin_processed_event_id"], origin)
                self.assertEqual(done["terminal_reason"], "interrupted" if recovered else "completed")
                if recovered:
                    self.assertTrue(done["watchdog_indexed"])
                    self.assertEqual(done["interruption_reason"], "executor_restart")
                    self.assertIn("执行器重启", done["answer"])
                    reported = (await server.phone_status(principal_id="owner", job_id=job_id))["jobs"][0]
                    self.assertEqual((reported["state"], reported["interruption_reason"]), ("interrupted", "executor_restart"))

    async def test_wire_lineage_rejects_invalid_identifiers(self):
        for args in ({"job_id": "../job-0123456789ab"}, {"origin_processed_event_id": "bad origin"}):
            with self.assertRaises(ValueError):
                await server.phone_task("read", principal_id="owner", effect={"kind": "read", "task_type": "read", "requested": True}, **args)

    async def test_schema_and_title(self):
        gate = asyncio.Event()

        async def fake(**_):
            await gate.wait()
            return {"success": True, "answer": "ok"}

        job_id = await self.start(fake, max_steps=500, title=" 点一杯\n香柠养乐多 " + "长" * 60)
        m = self.marker(job_id)
        self.assertEqual(set(m), KEYS)
        self.assertIsNone(m["phone_started_at"])
        self.assertIsNone(m["payment_owner"])
        self.assertEqual((m["state"], m["step"], m["max_steps"], m["app"], m["tier"]), ("waiting", 0, 120, "千问", "fast"))
        self.assertLessEqual(len(m["title"]), 40)
        self.assertTrue(m["title"].endswith("…"))
        self.assertTrue(m["title"].startswith("点一杯 香柠养乐多"))
        self.assertRegex(m["started_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(oct((self.spool / f"{job_id}.running.json").stat().st_mode & 0o777), "0o600")
        self.assertEqual([p.name for p in self.spool.glob("*.tmp")], [])
        self.assertEqual(server._title("", "  在千问里点\t一杯  \n第二行"), "在千问里点 一杯")
        self.assertEqual(server._title("", "核对测试报表，" + "internationalization " * 3), "核对测试报表，internationalization…")
        self.assertEqual(server._title("核对测试报表", "长指令" * 40), "核对测试报表")
        gate.set()
        await server._jobs[job_id]["task"]

    async def test_states_throttle_and_no_resurrection(self):
        writes, real = [], server._spool
        server._spool = lambda jid, rec, state: (writes.append((state, dict(rec))), real(jid, rec, state))[1]
        self.addCleanup(setattr, server, "_spool", real)

        class Handler:
            def __init__(self, job_id): self.job_id = job_id

            async def stream_events(self):
                from mobilerun.agent.fast_agent.events import FastAgentResponseEvent
                ev = FastAgentResponseEvent(thought="t")
                for _ in range(5):  # a burst inside one second: only the first step is written
                    yield ev
                server._jobs[self.job_id]["written"] = 0  # a second later the next step goes out
                yield ev

        async def fake(**_):
            job_id = server._job_id.get()
            with mock.patch.object(server, "_online", lambda *_: False):
                with self.assertRaises(RuntimeError):
                    async with server._errand(None, None):
                        pass  # state -> running is written before the phone is touched
            await server._count_steps(Handler(job_id), 80)
            return {"success": True, "answer": "ok"}

        job_id = await self.start(fake)
        task = server._jobs[job_id]["task"]
        await task
        running = [r for s, r in writes if s == "running"]
        self.assertEqual([(r["state"], r["step"]) for r in running], [("waiting", 0), ("running", 0), ("running", 1), ("running", 6)])
        self.assertFalse((self.spool / f"{job_id}.running.json").exists())
        self.assertTrue((self.spool / f"{job_id}.done.json").exists())
        server._write_running(job_id, force=True)  # a late step event after completion
        self.assertFalse((self.spool / f"{job_id}.running.json").exists())

    async def test_cancel_marker(self):
        async def fake(**_):
            await asyncio.sleep(60)

        job_id = await self.start(fake)
        task = server._jobs[job_id]["task"]
        states = []
        real = server._spool
        with mock.patch.object(server, "_spool", lambda j, r, s: (states.append(r["state"]) if s == "running" else None, real(j, r, s))[1]):
            (self.spool / f"{job_id}.cancel").write_text("")
            (self.spool / "job-000000000000.cancel").write_text("")  # unknown job
            (self.spool / "job-xyz.cancel").write_text("")  # not a job marker: left alone
            (self.spool / "notes.txt").write_text("")
            server._scan_cancels()
        self.assertEqual(states, ["stopping"])
        self.assertEqual(sorted(p.name for p in self.spool.glob("*.cancel")), ["job-xyz.cancel"])
        await task
        done = json.loads((self.spool / f"{job_id}.done.json").read_text())
        # The marker is written only by the owner's card control.
        self.assertEqual((done["success"], done["answer"], done["terminal_reason"]), (False, server.STOPPED, "cancelled_by_user"))
        self.assertNotIn(job_id, server._jobs)
        self.assertFalse((self.spool / f"{job_id}.running.json").exists())



if __name__ == "__main__":
    unittest.main()
