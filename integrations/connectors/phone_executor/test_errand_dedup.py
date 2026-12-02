"""Terminal rename races must never turn a completed errand into a new dispatch."""
import asyncio
import contextlib
import json
import os
import sys
import tempfile
import threading
import unittest
from xml.etree import ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server


class TerminalDedup(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.job = "job-0123456789ab"
        self.record = dict(job_id=self.job, principal_id="owner", task="叫车回家", app="千问",
                           success=True, terminal_reason="completed", answer="已叫车", finished_at=server._now())
        for patch in (mock.patch.object(server, "SPOOL", folder.name),
                      mock.patch.object(server, "PHONE_PROVIDER", "agentbay"),
                      mock.patch.object(server, "_login_phone", None)):
            patch.start()
            self.addCleanup(patch.stop)
        server._jobs.clear()
        self.addCleanup(server._jobs.clear)

    def terminal(self, state="done"):
        path = self.folder / f"{self.job}.{state}.json"
        path.write_text(json.dumps(self.record))
        return path

    async def dispatch(self):
        with mock.patch.object(server, "_start") as start:
            result = await server.phone_task(self.record["task"], app="千问", ride_ok=True, principal_id="owner", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
        start.assert_not_called()
        return result

    async def test_server_job_replay_cannot_start_twice_even_with_repeat(self):
        gate = asyncio.Event()
        async def fake(**_):
            await gate.wait()
            return {"success": False, "answer": "failed once"}
        async def dispatch(job_id, goal=None, task_type="read"):
            return await server.phone_task(goal or self.record["task"], app="千问", principal_id="owner",
                                           job_id=job_id, repeat=True,
                                           effect={"kind": "read" if task_type == "read" else "external",
                                                   "task_type": task_type, "requested": True})
        with mock.patch.object(server, "_errand_task", fake), mock.patch.object(server, "_start", wraps=server._start) as start:
            first, replay = await asyncio.gather(dispatch(self.job), dispatch(self.job))
            self.assertEqual((first["status"], replay["status"]), ("started", "already_running"))
            self.assertEqual(start.call_count, 1)
            with self.assertRaisesRegex(ValueError, "ERRAND_JOB_PAYLOAD_MISMATCH"):
                await dispatch(self.job, "更换任务目标")
            with self.assertRaisesRegex(ValueError, "ERRAND_JOB_PAYLOAD_MISMATCH"):
                await dispatch(self.job, task_type="purchase_errand")
            task = server._jobs[self.job]["task"]
            gate.set()
            await task
            # A failed terminal and the ordinary goal-dedup age limit cannot reopen this call identity.
            path = self.folder / f"{self.job}.done.json"
            old = server.time.time() - server.RECENT_S - 1
            record = json.loads(path.read_text())
            record["finished_at"] = datetime.fromtimestamp(old, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            path.write_text(json.dumps(record))
            replay = await dispatch(self.job)
            self.assertEqual((replay["status"], replay["job_id"]), ("duplicate", self.job))
            self.assertIn("failed once", replay["answer"])
            with self.assertRaisesRegex(ValueError, "ERRAND_JOB_PAYLOAD_MISMATCH"):
                await dispatch(self.job, "更换任务目标")
            with self.assertRaisesRegex(ValueError, "ERRAND_JOB_PAYLOAD_MISMATCH"):
                await dispatch(self.job, task_type="purchase_errand")
            self.assertEqual(start.call_count, 1)
            new_id = "job-abcdef012345"
            self.assertEqual((await dispatch(new_id))["status"], "started")
            await server._jobs[new_id]["task"]
            self.assertEqual(start.call_count, 2)

    async def test_overlapping_non_agentbay_probes_start_one_task_for_same_job_or_goal(self):
        for case, ids in (("same_job", ("job-111111111111", "job-111111111111")),
                          ("same_goal", ("job-222222222222", "job-333333333333"))):
            with self.subTest(case=case):
                entered, release, running_gate = asyncio.Event(), threading.Event(), asyncio.Event()
                loop, lock, count = asyncio.get_running_loop(), threading.Lock(), 0
                goal = f"并发派工只执行一次-{case}"

                def online():
                    nonlocal count
                    with lock:
                        count += 1
                        if count == 2:
                            loop.call_soon_threadsafe(entered.set)
                    if not release.wait(5):
                        raise TimeoutError("backend probe did not resume")
                    return True

                async def action(**_):
                    await running_gate.wait()
                    return {"success": True, "answer": "synthetic action complete"}

                async def send(job_id):
                    return await server.phone_task(goal, app="千问", principal_id="owner", job_id=job_id,
                        repeat=True, effect={"kind": "external", "task_type": "purchase_errand", "requested": True})

                with mock.patch.object(server, "PHONE_PROVIDER", "mac-resident"), \
                     mock.patch.object(server, "_online", side_effect=online), \
                     mock.patch.object(server, "_errand_task", side_effect=action) as work, \
                     mock.patch.object(server, "_start", wraps=server._start) as start:
                    pending = [asyncio.create_task(send(jid)) for jid in ids]
                    try:
                        await asyncio.wait_for(entered.wait(), 5)
                    finally:
                        release.set()
                    results = await asyncio.gather(*pending)
                    self.assertCountEqual([item["status"] for item in results], ["started", "already_running"])
                    self.assertEqual(start.call_count, 1)
                    started = next(item for item in results if item["status"] == "started")
                    self.assertEqual(next(item for item in results if item["status"] == "already_running")["job_id"], started["job_id"])
                    running_gate.set()
                    await server._jobs[started["job_id"]]["task"]
                    work.assert_awaited_once()

    async def test_ten_duplicate_submits_execute_only_once_each(self):
        for case in range(10):
            with self.subTest(replay=case):
                jid, goal, gate = f'job-{case + 1:012x}', f'办理第{case}项事务', asyncio.Event()
                async def action(**_):
                    await gate.wait()
                    return {'success': True, 'answer': 'fake action finished'}
                async def send():
                    return await server.phone_task(goal, app='千问', principal_id='owner',
                        job_id=jid, repeat=True, effect={'kind': 'external',
                        'task_type': 'purchase_errand', 'requested': True})
                with mock.patch.object(server, '_errand_task', side_effect=action) as work, \
                     mock.patch.object(server, '_start', wraps=server._start) as start:
                    first, second = await send(), await send()
                    self.assertEqual((first['status'], second['status']), ('started', 'already_running'))
                    gate.set()
                    await server._jobs[jid]['task']
                    self.assertEqual(start.call_count, 1)
                    work.assert_awaited_once()  # 10 accepted tasks, 0 duplicate actions.

    async def test_ten_restarts_do_not_reissue_uncertain_mac_actions(self):
        for case in range(10):
            with self.subTest(restart=case):
                jid, goal = f'job-{case + 32:012x}', f'提交第{case}号订单'
                marker = self.folder / f'{jid}.running.json'
                marker.write_text(json.dumps({'job_id': jid, 'principal_id': 'owner', 'task': goal,
                    'app': '千问', 'tier': 'fast', 'state': 'running', 'phone_started_at': server._now(),
                    'backend': {'provider': 'mac-resident', 'device': '127.0.0.1:5555'}}))
                server._recover_interrupted()  # This fixture's agentbay worker cannot own Mac work.
                self.assertTrue(marker.exists())
                with mock.patch.object(server, 'PHONE_PROVIDER', 'mac-resident'), \
                     mock.patch.object(server, 'PHONE_SERIAL', '127.0.0.1:5555'):
                    server._recover_interrupted()
                with mock.patch.object(server, '_start') as start, mock.patch.object(server, '_online') as online:
                    result = await server.phone_task(goal, app='千问', principal_id='owner', repeat=True,
                        effect={'kind': 'external', 'task_type': 'purchase_errand', 'requested': True})
                self.assertEqual((result['status'], result['original_job_id']), ('reconciliation_required', jid))
                self.assertEqual(result['backend']['provider'], 'mac-resident')
                start.assert_not_called()
                online.assert_not_called()

    async def test_ten_restart_switches_block_unknown_but_not_completed_jobs(self):
        for case in range(10):
            with self.subTest(restart_switch=case):
                old, new = f'job-{case + 64:012x}', f'job-{case + 96:012x}'
                goal = f'重启前的原后端任务{case}'
                backend = {'provider': 'mac-resident', 'device': '127.0.0.1:5555'}
                record = {'job_id': old, 'principal_id': 'owner', 'task': goal,
                          'app': '千问', 'backend': backend}
                marker = self.folder / f'{old}.running.json'
                marker.write_text(json.dumps({**record, 'state': 'running',
                                              'phone_started_at': server._now()}))
                self.assertEqual(server.PHONE_PROVIDER, 'agentbay')
                server._recover_interrupted()  # The restarted cloud worker does not own this Mac job.
                self.assertTrue(marker.exists())
                async def dispatch():
                    return await server.phone_task(goal, app='千问', principal_id='owner',
                        job_id=new, repeat=True, effect={'kind': 'read',
                        'task_type': 'read_app', 'requested': True})
                with mock.patch.object(server, '_start') as start, \
                     mock.patch.object(server, '_errand_task', new_callable=mock.AsyncMock) as action:
                    blocked = await dispatch()
                self.assertEqual((blocked['status'], blocked['code']),
                                 ('retryable', 'ERRAND_DEDUP_STATE_UNKNOWN'))
                start.assert_not_called()
                action.assert_not_awaited()

                # The original backend's verified terminal permits an explicit new request.
                marker.unlink()
                terminal = self.folder / f'{old}.done.json'
                terminal.write_text(json.dumps({**record, 'success': True, 'terminal_reason': 'completed',
                                                'finished_at': server._now(), 'answer': 'Mac 已完成'}))
                with mock.patch.object(server, '_errand_task', new_callable=mock.AsyncMock,
                                       return_value={'success': True, 'answer': 'cloud completed'}) as action:
                    accepted = await dispatch()
                    self.assertEqual(accepted['status'], 'started')
                    await server._jobs[new]['task']
                action.assert_awaited_once()
                saved = json.loads((self.folder / f'{new}.done.json').read_text())
                self.assertEqual(saved['backend']['provider'], 'agentbay')
                terminal.unlink()

    async def test_pre_agent_login_failure_can_retry_after_login_without_waiving_unknown_agent_effects(self):
        goal, next_id = "打开千问提交预约", "job-444444444444"
        effect = {"kind": "external", "task_type": "purchase_errand", "requested": True}

        @contextlib.asynccontextmanager
        async def phone(*_, **__):
            job = server._jobs[server._job_id.get()]
            job["phone_started_at"] = server._now()
            server._write_running(server._job_id.get(), force=True, durable=True)
            yield

        @contextlib.asynccontextmanager
        async def transports(*_, **__):
            yield None

        async def dispatch(jid):
            return await server.phone_task(goal, app="千问", principal_id="owner", job_id=jid, effect=effect)

        logged_out = ET.fromstring('<hierarchy><node package="com.aliyun.tongyi" text="登录/注册"/></hierarchy>')
        logged_in = ET.fromstring("<hierarchy/>")
        with mock.patch.object(server, "PHONE_PROVIDER", "mac-resident"), \
             mock.patch.object(server, "_online", return_value=True), \
             mock.patch.object(server, "_resolve_models", new_callable=mock.AsyncMock, return_value=None), \
             mock.patch.object(server, "_model_transports", side_effect=transports), \
             mock.patch.object(server, "_errand", side_effect=phone), \
             mock.patch.object(server, "prepare_ocr", return_value=None), \
             mock.patch.object(server, "_phone_step", new_callable=mock.AsyncMock), \
             mock.patch.object(server, "_shell", return_value=""), \
             mock.patch.object(server, "_driver", new_callable=mock.AsyncMock), \
             mock.patch.object(server, "_launched_app_tree", new_callable=mock.AsyncMock,
                               side_effect=[logged_out, logged_in]), \
             mock.patch.object(server, "_agent", new_callable=mock.AsyncMock,
                               return_value={"success": True, "answer": "synthetic booking complete", "steps": 1}) as agent, \
             mock.patch.object(server.asyncio, "sleep", new_callable=mock.AsyncMock):
            first = await dispatch(self.job)
            self.assertEqual(first["status"], "started")
            await server._jobs[self.job]["task"]
            saved = json.loads((self.folder / f"{self.job}.done.json").read_text())
            self.assertEqual(saved["error_code"], "APP_LOGIN_REQUIRED")
            self.assertTrue(saved["phone_started_at"])
            self.assertIs(saved["business_action_not_started"], True)
            agent.assert_not_awaited()
            self.assertEqual((await dispatch(self.job))["status"], "duplicate")  # Call identity remains immutable.
            after_login = await dispatch(next_id)
            self.assertEqual(after_login["status"], "started")
            await server._jobs[next_id]["task"]
            agent.assert_awaited_once()

    async def test_login_error_after_agent_started_still_requires_reconciliation(self):
        self.record.update(success=False, terminal_reason="failed", task_type="purchase_errand",
                           phone_started_at=server._now(), error_code="APP_LOGIN_REQUIRED",
                           answer="APP_LOGIN_REQUIRED: 千问",
                           finished_at=datetime.fromtimestamp(server.time.time() - server.RECENT_S - 1,
                               timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
        self.terminal()
        with mock.patch.object(server, "_start") as start:
            result = await server.phone_task(self.record["task"], app="千问", principal_id="owner", repeat=True,
                effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
        self.assertEqual((result["status"], result["original_job_id"]), ("reconciliation_required", self.job))
        start.assert_not_called()

    async def test_failed_unknown_job_requires_original_backend_check_even_with_repeat(self):
        self.record.update(success=False, terminal_reason="interrupted", answer="unknown",
                           backend={"provider": "mac-resident", "device": "127.0.0.1:5555"},
                           finished_at=datetime.fromtimestamp(server.time.time() - server.RECENT_S - 1,
                               timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
        # A newer completed request must not hide an older uncertain effect.
        newer = {**self.record, "job_id": "job-fedcba987654", "success": True,
                 "terminal_reason": "completed", "finished_at": server._now()}
        (self.folder / f"{newer['job_id']}.done.json").write_text(json.dumps(newer))
        for reason in ("interrupted", "cancelled_by_user"):
            with self.subTest(reason=reason):
                self.record["terminal_reason"] = reason
                self.terminal()
                with mock.patch.object(server, "_start") as start, mock.patch.object(server, "_online") as online:
                    result = await server.phone_task(self.record["task"], app="千问", principal_id="owner", repeat=True,
                        effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
                self.assertEqual((result["status"], result["original_job_id"]), ("reconciliation_required", self.job))
                self.assertEqual(result["backend"]["provider"], "mac-resident")
                start.assert_not_called()
                online.assert_not_called()

    async def test_report_failure_preserves_executor_status_and_prevents_redispatch(self):
        self.record["delivery_failure"] = dict(error_code="FORMAL_TEXT_OUTPUT_INVALID", failed_at=server._now())
        for state in ("delivery-failed", "invalid"):
            with self.subTest(state=state):
                path = self.terminal(state)
                result = await self.dispatch()
                self.assertEqual((result["status"], result["job_id"]), ("duplicate", self.job))
                status = server.job_status(server.SPOOL, server._jobs, "owner")
                self.assertEqual((status["jobs"][0]["success"], status["jobs"][0]["terminal_reason"]), (True, "completed"))
                path.unlink()

    async def test_targeted_old_completed_identity_remains_deduplicated(self):
        old = server.time.time() - server.RECENT_S - 1
        self.record["finished_at"] = datetime.fromtimestamp(old, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self.terminal()
        self.assertIsNone(server._same_errand(self.record["task"], "千问", "owner"))
        with mock.patch.object(server, "_start") as start:
            result = await server.phone_task(self.record["task"], app="千问", ride_ok=True, principal_id="owner",
                job_id=self.job, repeat=True, effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
        self.assertEqual((result["status"], result["job_id"]), ("duplicate", self.job))
        start.assert_not_called()

    async def test_rename_after_directory_snapshot_resolves_by_job_identity(self):
        for target in ("notified", "delivered"):
            with self.subTest(target=target):
                source = self.terminal()
                dest = self.folder / f"{self.job}.{target}.json"
                real_glob, real_iterdir = Path.glob, Path.iterdir
                renamed = False

                def snapshot(paths):
                    nonlocal renamed
                    names = list(paths)
                    if not renamed:
                        source.rename(dest)
                        renamed = True
                    return iter(names)

                with mock.patch.object(Path, "glob", lambda p, pattern: snapshot(real_glob(p, pattern))), \
                     mock.patch.object(Path, "iterdir", lambda p: snapshot(real_iterdir(p))):
                    result = await self.dispatch()
                self.assertTrue(renamed)
                self.assertEqual((result["status"], result["job_id"]), ("duplicate", self.job))
                dest.unlink()

    async def test_rename_immediately_before_read_follows_entire_terminal_family(self):
        self.terminal()
        real_open = Path.open
        moves = {"done": "notified", "notified": "delivered"}

        def opening(path, *args, **kwargs):
            state = path.name.split(".")[-2]
            if state in moves and path.exists():
                path.rename(path.with_name(f"{self.job}.{moves[state]}.json"))
            return real_open(path, *args, **kwargs)

        with mock.patch.object(Path, "open", opening):
            result = await self.dispatch()
        self.assertEqual((result["status"], result["job_id"]), ("duplicate", self.job))
        self.assertTrue((self.folder / f"{self.job}.delivered.json").exists())

    async def test_directory_stream_omitting_a_moving_name_is_rescanned(self):
        self.terminal()
        real_iterdir = Path.iterdir
        moves = iter((("done", "notified"), ("notified", "delivered")))

        def listing(folder):
            transition = next(moves, None)
            if transition:
                before, after = transition
                (folder / f"{self.job}.{before}.json").rename(folder / f"{self.job}.{after}.json")
                return iter(())  # POSIX readdir does not promise a snapshot across concurrent renames.
            return real_iterdir(folder)

        with mock.patch.object(Path, "iterdir", listing):
            result = await self.dispatch()
        self.assertEqual((result["status"], result["job_id"]), ("duplicate", self.job))

    async def test_unknown_terminal_state_is_retryable_and_never_starts(self):
        for failure in ("missing", "permission", "malformed", "missing_scope", "unknown_reason", "invalid"):
            with self.subTest(failure=failure):
                source = self.terminal("invalid" if failure == "invalid" else "done")
                real_open = Path.open

                def opening(path, *args, **kwargs):
                    if path == source:
                        if failure == "missing":
                            path.unlink(missing_ok=True)
                        if failure == "permission":
                            raise PermissionError("unreadable terminal")
                    return real_open(path, *args, **kwargs)

                if failure == "malformed":
                    source.write_text("{")
                if failure == "missing_scope":
                    source.write_text(json.dumps({"job_id": self.job}))
                if failure == "unknown_reason":
                    source.write_text(json.dumps({**self.record, "success": False, "terminal_reason": "unknown-wire-value"}))
                with mock.patch.object(Path, "open", opening):
                    result = await self.dispatch()
                self.assertEqual(result["status"], "retryable")
                self.assertTrue(result["retryable"])
                self.assertEqual(result["code"], "ERRAND_DEDUP_STATE_UNKNOWN")
                source.unlink(missing_ok=True)

    async def test_readable_bad_record_blocks_only_its_principal_and_task(self):
        for state, record in (("invalid", self.record), ("done", {**self.record, "answer": None}),
                              ("invalid", {**self.record, "app": "corrupt-app"}),
                              ("invalid", {"principal_id": "owner", "task": self.record["task"]})):
            with self.subTest(state=state, record=record):
                path = self.terminal(state)
                path.write_text(json.dumps(record))
                self.assertEqual((await self.dispatch())["status"], "retryable")
                for principal, goal in (("other-owner", self.record["task"]), ("owner", "查明天天气")):
                    with mock.patch.object(server, "_start") as start:
                        result = await server.phone_task(goal, app="千问", principal_id=principal, effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
                    self.assertEqual(result["status"], "started")
                    start.assert_called_once()
                if record.get("app") in server.APPS:
                    with mock.patch.object(server, "_start") as start:
                        result = await server.phone_task(self.record["task"], app="高德", principal_id="owner", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
                    self.assertEqual(result["status"], "started")
                    start.assert_called_once()
                path.unlink()

    async def test_unreadable_record_blocks_all_and_cannot_age_out_by_mtime(self):
        path = self.terminal()
        real_open = Path.open

        def opening(candidate, *args, **kwargs):
            if candidate == path:
                raise PermissionError("unreadable terminal")
            return real_open(candidate, *args, **kwargs)

        with mock.patch.object(Path, "open", opening), mock.patch.object(server.logging, "error") as alert:
            for principal in ("owner", "other-owner", "owner"):
                with mock.patch.object(server, "_start") as start:
                    result = await server.phone_task("另一个任务", app="千问", principal_id=principal, effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
                self.assertEqual(result["status"], "retryable")
                start.assert_not_called()
            alert.assert_called_once()
            self.assertIn(self.job, str(alert.call_args))
            old = server.time.time() - server.RECENT_S - 1
            os.utime(path, (old, old))
            with mock.patch.object(server, "_start") as start:
                result = await server.phone_task("另一个任务", app="千问", principal_id="owner", effect={"kind": "external", "task_type": "purchase_errand", "requested": True})
            self.assertEqual(result["status"], "retryable")
            start.assert_not_called()
            alert.assert_called_once()


if __name__ == "__main__":
    unittest.main()
