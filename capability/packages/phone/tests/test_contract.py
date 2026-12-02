"""Offline contracts exercise the same projection and transport in real and fake hosts."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))
from capability.packages.phone.server import receipts
from capability.packages.phone.server import host
import yaml
from jsonschema import Draft202012Validator, FormatChecker

PACKAGE = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / "capability/contracts/receipt.v1.schema.json").read_text())


class Contract(unittest.TestCase):
    def test_failed_ride_retries_only_when_executor_proves_phone_handoff_never_started(self):
        for evidence, expected in [({'phone_started_at': None}, 'allowed'),
                                   ({'phone_started_at': '2026-11-01T00:00:00Z'}, 'after_check'), ({}, 'after_check')]:
            body = receipts.project({'success': False, 'terminal_reason': 'failed', 'task_type': 'ride_request', **evidence},
                                    job_id='job-0123456789ab', revision=1)
            self.assertEqual(body['next']['retry'], expected)

    def test_unknown_payment_requiring_owner_check_remains_unknown_on_a_waiting_card(self):
        body = receipts.project({'success': False, 'error_code': 'PAYMENT_LINEAGE_OWNER_CHECK_REQUIRED',
            'payment_intent': 'pi-fixture', 'payment_outcome': 'unknown'}, job_id='job-0123456789ab', revision=3)
        self.assertEqual(body['status']['state'], 'waiting')
        self.assertEqual(body['next']['waiting_on'], 'owner')
        self.assertEqual(body['next']['check_with'], 'phone_status')
        self.assertTrue(any(fact['about'] == 'payment_state' for fact in body['unknowns']))
        self.assertEqual(body['effects'], [])

    def test_receipt_result_shapes(self):
        for fixture in yaml.safe_load((PACKAGE / "tests/contract.yaml").read_text())["fixtures"]:
            with self.subTest(fixture=fixture["id"]):
                body = receipts.project(fixture["input"], job_id="job-0123456789ab", revision=1)
                Draft202012Validator(SCHEMA, format_checker=FormatChecker()).validate(body)
                self.assertEqual(body["status"]["state"], fixture["state"])
                result = receipts.result(body)
                self.assertEqual(len(result["content"]), 1)
                self.assertEqual(result["structuredContent"], body)
                if fixture["state"] == "unknown":
                    self.assertEqual(body["next"]["retry"], "after_check")
                    self.assertEqual(body["next"]["check_with"], "phone_check")
                if fixture["id"] == "empty_status":
                    self.assertNotIn("job", body)

    def test_manifest_and_adapter_limits(self):
        manifest = json.loads((PACKAGE / "plugin.json").read_text())
        for name, value in [("manifest.v1.schema.json", manifest["extensions"]["ai.yimi.capability"]),
                            ("upstream/plugin-1.0.0.schema.json", manifest)]:
            Draft202012Validator(json.loads((ROOT / "capability/contracts" / name).read_text())).validate(value)
        for module in manifest["extensions"]["ai.yimi.capability"]["provenance"]["adapter_modules"]:
            self.assertLessEqual(len((PACKAGE / module).read_text().splitlines()), 200, module)

    def test_finished_job_receipt_content_is_its_result(self):
        # 11-08: a sub-agent read a receipt without the shops the errand_result reported (RQ-289).
        trace = {"findings": {"verified": ["一点点 16.60元", "喜茶 19元"], "not_verified": [], "last_screen_text": "", "truncated": False}}
        done = {"success": True, "terminal_reason": "completed", "task_type": "read", "answer": "两家都查到了",
                "finished_at": "2026-11-09T01:00:00.000Z"}
        for record, texts in (({**done, "trace": trace}, trace["findings"]["verified"]), (done, ["两家都查到了"]),
                              ({**done, "payment_intent": "pi-fixture"}, [])):
            body = receipts.project(record, job_id="job-0123456789ab", revision=1)
            self.assertEqual([(item["text"], item["provenance"]) for item in body["content"] if item["key"] == "执行手机读取"],
                             [(text, "observed") for text in texts])

    def test_payment_terminal_gives_the_push_its_paid_and_unknown_states(self):
        # P0: the offline push titles 「已付款」 from a verified spend effect and 「付款结果不明」 from state unknown.
        job = {"principal_id": "owner", "payment_intent": "pi-fixture", "phone_started_at": "2026-11-09T01:00:00Z",
               "task_type": "purchase_errand"}
        # Answers as payment_checkpoint._answer and the restart recovery write them.
        for result, reason, paid in (({"success": True, "answer": "【已付款】¥16.6 一点点", "payment_outcome": "paid"}, "completed", True),
                                     ({"success": False, "answer": "【付款结果不明】付款状态需要只读核对；不会再付一次。",
                                       "payment_outcome": "unknown"}, "failed", False),
                                     ({"success": False, "answer": "【付款结果不明】云手机执行器重启，付款状态没有确认。"}, "interrupted", False)):
            record = {**job, **result, "terminal_reason": reason, "finished_at": "2026-11-09T01:01:00.000Z",
                      **host.executor.payment_lineage.terminal(job, result)}
            body = receipts.project(record, job_id="job-0123456789ab", revision=1)
            with self.subTest(reason=reason):
                self.assertEqual(any(f["kind"] == "spend" and f["verification"] == "verified" for f in body["effects"]), paid)
                self.assertEqual(body["status"]["state"], "succeeded" if paid else "unknown")

    def test_possible_payment_without_intent_is_a_payment_unknown_receipt(self):
        # 【可能已付款】: no payment authority, yet the screen shows an order or payment; the owner must be told to check.
        driver = SimpleNamespace(payment_intent=None, ride_ok=True, login_required=None)
        runtime = SimpleNamespace(_signs_after=AsyncMock(return_value={"已支付"}))
        result = asyncio.run(host.executor.payment_guard.finish_agent(runtime, driver, None, "千问", None,
                                                                      {"success": True, "answer": "已下单"}, False, False, set(), set()))
        record = {"principal_id": "owner", "task_type": "purchase_errand", "phone_started_at": "2026-11-09T01:00:00Z",
                  "terminal_reason": "failed", "finished_at": "2026-11-09T01:01:00.000Z", **result}
        body = receipts.project(record, job_id="job-0123456789ab", revision=1)
        self.assertTrue(result["answer"].startswith("【可能已付款】"))
        self.assertEqual(body["status"]["state"], "unknown")
        self.assertIn("payment_state", [fact["about"] for fact in body["unknowns"]])

    def test_read_send_refusal_projects_failed_without_retry_or_effect(self):
        for task_type in ("read", "read_app"):
            record = {"success": False, "status": "rejected", "error_code": "READ_TASK_SEND_BLOCKED",
                      "task_type": task_type, "phone_started_at": "2026-11-03T00:00:00Z",
                      "answer": "只读任务禁止发送；改用发送类任务重新申请"}
            body = receipts.project(record, job_id="job-0123456789ab", revision=1)
            Draft202012Validator(SCHEMA).validate(body)
            self.assertEqual(body["status"]["state"], "failed")
            self.assertEqual(body["status"]["reason_code"], "READ_TASK_SEND_BLOCKED")
            self.assertEqual(body["next"]["retry"], "forbidden")
            self.assertEqual(body["effects"], [])

    def test_screen_values_are_exact_and_payment_private(self):
        record = {"success": True, "task_type": "read_app", "partial_findings": {
            "last_screen_text": "￥16.60，预计23分钟。订单号：20261024001"}}
        body = receipts.project(record, job_id="job-0123456789ab", revision=1)
        self.assertEqual([(v["value"], v["unit"]) for v in body["values"]],
                         [(16.6, "CNY"), (23, "min"), ("20261024001", "none")])
        self.assertEqual(body["values"][0]["display"], "16.60")
        for v in body["values"]:
            self.assertEqual(v["provenance"], "observed")
            self.assertTrue(v["as_of"])
        record["payment_intent"] = "pi-private"
        private = receipts.project(record, job_id="job-0123456789ab", revision=2)
        self.assertEqual(private["values"], [])

    def test_spool_revisions_survive_terminal_and_restart(self):
        job = {}
        running = {"state": "running", "job_id": "job-0123456789ab"}
        receipts.stamp(running["job_id"], running, job)
        first = running["capability_receipt"]["job"]["revision"]
        receipts.stamp(running["job_id"], running, job)
        second = running["capability_receipt"]["job"]["revision"]
        recovered = json.loads(json.dumps(running))
        recovered.update(success=False, terminal_reason="interrupted")
        receipts.stamp(running["job_id"], recovered)
        self.assertLess(first, second)
        self.assertLess(second, recovered["capability_receipt"]["job"]["revision"])
        self.assertEqual(recovered["capability_receipt"]["status"]["state"], "unknown")


class Host(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for p in (patch.object(host.executor, "SPOOL", self.tmp.name), patch.object(host.executor, "_jobs", {}),
                  patch.object(host.executor, "PHONE_PROVIDER", "fake"), patch.object(host.executor, "_online", lambda: True)):
            p.start()
            self.addCleanup(p.stop)

    async def test_paired_mac_control_link_reaches_the_child_caller(self):
        context = {"run_id": "run", "child_id": "child", "tool_call_id": "call"}
        with patch.object(host.executor, "PHONE_PROVIDER", "mac-android"), \
             patch.object(host.executor.mac_android, "request", return_value=(
                 {"device_id": "mac-fixture"}, {"provider": "mac-android", "status": "unavailable", "state": "stopped"})) as resolve:
            result = await host.phone_control_link("owner", context=context)
        body = result.structuredContent
        Draft202012Validator(SCHEMA).validate(body)
        self.assertEqual(body["status"]["state"], "succeeded")
        self.assertEqual([item["text"] for item in body["content"] if item["key"] == "view_url"], ["yimi-phone://open"])
        resolve.assert_called_once_with(context)

    async def test_paired_mac_start_reports_progress_until_the_device_is_ready(self):
        with patch.object(host.executor, "PHONE_PROVIDER", "mac-android"), \
             patch.object(host.executor.mac_android, "request", return_value=(
                 {"device_id": "mac-fixture"}, {"provider": "mac-android", "status": "starting", "state": "starting"})):
            body = (await host.phone_start("owner", context={"run_id": "run"})).structuredContent
        Draft202012Validator(SCHEMA).validate(body)
        self.assertEqual(body["status"]["state"], "running")
        self.assertEqual(body["next"]["waiting_on"], "external")

    async def test_control_link_projects_each_fresh_sdk_link_instead_of_cached_status(self):
        provider = SimpleNamespace(status=Mock(return_value={"stage": "ready", "view_url": "https://view.example/stale"}),
            control_link=Mock(side_effect=["https://view.example/fresh-1", "https://view.example/fresh-2"]))
        with patch.object(host.executor, "PHONE_PROVIDER", "agentbay"), \
             patch.dict(sys.modules, {"agentbay_phone": provider}):
            for link in ("https://view.example/fresh-1", "https://view.example/fresh-2"):
                result = await host.phone_control_link("owner")
                body = result.structuredContent
                Draft202012Validator(SCHEMA).validate(body)
                self.assertEqual([item["text"] for item in body["content"] if item["key"] == "view_url"], [link])
                self.assertNotIn("https://view.example/stale", json.dumps(body))
                self.assertEqual(body["effects"], [])
                self.assertEqual(result.content[0].text, "succeeded")
        self.assertEqual(host.MANIFEST["tools"]["phone_control_link"]["effect"], "observe")

    async def test_stopped_control_link_omits_the_expired_url_instead_of_projecting_none(self):
        provider = SimpleNamespace(status=Mock(return_value={"stage": "closed", "view_url": "https://view.example/stale"}),
            control_link=Mock(return_value=None))
        with patch.object(host.executor, "PHONE_PROVIDER", "agentbay"), \
             patch.dict(sys.modules, {"agentbay_phone": provider}):
            result = await host.phone_control_link("owner")
        body = result.structuredContent
        Draft202012Validator(SCHEMA).validate(body)
        self.assertNotIn("view_url", [item["key"] for item in body["content"]])
        self.assertNotIn("https://view.example/stale", json.dumps(body))
        self.assertNotIn("None", [item["text"] for item in body["content"]])
        self.assertEqual(body["status"]["state"], "succeeded")
        self.assertEqual(body["effects"], [])

    async def test_empty_and_list_status_are_successful_queries_without_execution_jobs(self):
        jobs = [{"job_id": "job-0123456789ab", "success": False},
                {"job_id": "job-ffffffffffff", "state": "running"}]
        for observed in ([], jobs[:1], jobs):
            with self.subTest(jobs=observed), patch.object(host.executor, "phone_status", AsyncMock(return_value={"jobs": observed})):
                body = (await host.phone_status("owner")).structuredContent
                Draft202012Validator(SCHEMA).validate(body)
                self.assertEqual(body["status"]["state"], "succeeded")
                self.assertNotIn("job", body)
                self.assertEqual([job["job"]["id"] for job in body["jobs"]], [job["job_id"] for job in observed])

    async def test_status_never_starts_a_check_and_check_has_a_declared_bound_identity(self):
        owner = {"principal_id": "owner", "app": "千问", "of_job": "job-0123456789ab", "intent_id": "pi-unknown"}
        with patch.object(host.payment, "unresolved", return_value=owner), \
             patch.object(host.payment, "start_check") as start, \
             patch.object(host.executor, "phone_status", AsyncMock(return_value={"jobs": []})):
            body = (await host.phone_status("owner", owner["of_job"])).structuredContent
            self.assertEqual(body["status"]["state"], "unknown")
            self.assertEqual(body["next"]["retry"], "allowed")
            self.assertNotIn("job", body)
            start.assert_not_called()
        query, check = host.MANIFEST["tools"]["phone_status"], host.MANIFEST["tools"]["phone_check"]
        self.assertFalse(query.get("long_running", False))
        self.assertNotIn("check_job_id", query["context_inject"])
        self.assertTrue(check["long_running"])
        self.assertEqual(check["target"], "$.job_id")
        self.assertIn("check_job_id", check["context_inject"])
        self.assertNotIn("job_id", check["context_inject"])

    async def test_check_returns_the_real_platform_job_and_status_resolves_its_terminal_receipt(self):
        original, checked = "job-0123456789ab", "job-ffffffffffff"
        Path(self.tmp.name, original + ".delivered.json").write_text(json.dumps({
            "job_id": original, "principal_id": "owner", "app": "千问", "task": "synthetic order",
            "payment_intent": "pi-fixture", "phone_started_at": "2026-10-24T01:00:00Z", "payment_outcome": "unknown",
            "finished_at": "2026-10-24T01:00:01.000Z", "success": False, "answer": "unknown"}))
        async def check(executor, task):
            self.assertEqual(task["check_owner"]["of_job"], original)
            return {"success": True, "payment_observation": {"state": "unpaid"}, "answer": "synthetic read"}
        with patch.object(host.payment, "check_order", side_effect=check) as read:
            first = (await host.phone_check("owner", original, check_job_id=checked,
                                           origin_processed_event_id="d:trusted")).structuredContent
            self.assertEqual(first["job"]["id"], checked)
            self.assertTrue(Path(self.tmp.name, checked + ".running.json").exists())
            await host.executor._jobs[checked]["task"]
            final = (await host.phone_status("owner", checked)).structuredContent
            self.assertEqual(final["status"]["state"], "succeeded")
            self.assertEqual(final["job"]["id"], checked)
            self.assertGreater(final["job"]["revision"], first["job"]["revision"])
            self.assertIsNone(host.payment.unresolved(host.executor, "owner"))
            repeated = (await host.phone_check("owner", original)).structuredContent
            self.assertEqual(repeated, final)
            read.assert_called_once()

    async def test_all_declared_tools_and_no_effect_parameter(self):
        tools = await host.mcp.list_tools()
        self.assertEqual({t.name for t in tools}, set(host.MANIFEST["tools"]))
        self.assertEqual(len(tools), 9)
        for t in tools:
            self.assertNotIn("effect", t.inputSchema["properties"])

    async def test_real_job_start_progress_done_and_status(self):
        release = asyncio.Event()
        # 11-08: a sub-agent polling phone_status saw only the numbers and denied the shops errand_result reported.
        shops = "；".join(f"第{i}家奶茶店，16.60元，预计23分钟送达" for i in range(1, 16))
        async def task(**args):
            await release.wait()
            return {"success": True, "answer": shops, "observed_values": [
                {"key": "价格", "value": "16.60", "unit": "CNY", "source": "screen", "provenance": "observed"}]}
        with patch.object(host.executor, "_errand_task", task):
            with patch.object(host.executor, "PHONE_PROVIDER", "agentbay"), \
                 patch.object(host.executor, "PHONE_SERIAL", "stale-local-device"):
                started = await host.phone_task("读取价格", "read_app", principal_id="owner", owner_requested=True)
            first = started.structuredContent
            backend = next(item["text"] for item in first["content"] if item["key"] == "执行后端")
            self.assertEqual(json.loads(backend), {"provider": "agentbay"})
            jid = first["job"]["id"]
            host.executor._jobs[jid]["state"] = "running"
            host.executor._write_running(jid, force=True)
            progress = (await host.phone_status("owner", jid)).structuredContent
            self.assertEqual(progress["status"]["state"], "running")
            self.assertGreater(progress["job"]["revision"], first["job"]["revision"])
            work = host.executor._jobs[jid]["task"]
            release.set()
            await work
            final = (await host.phone_status("owner", jid)).structuredContent
            self.assertEqual(final["status"]["state"], "succeeded")
            self.assertGreater(final["job"]["revision"], progress["job"]["revision"])
            self.assertEqual(final["values"][0]["value"], "16.60")
            reported = json.loads(Path(self.tmp.name, jid + ".done.json").read_text())["answer"]
            self.assertIn(shops, reported)
            self.assertIn({"key": "执行手机读取", "text": reported, "provenance": "observed"}, final["content"])
            self.assertEqual((await host.phone_status("other", jid)).structuredContent.get("jobs"), [])

    async def test_uncertain_send_replay_preserves_unknown_without_forging_a_new_job_revision(self):
        original_id, new_id = "job-0123456789ab", "job-ffffffffffff"
        async def uncertain(**args):
            host.executor._jobs[original_id]["phone_started_at"] = host.executor._now()
            return {"success": False, "answer": "input result unknown"}
        with patch.object(host.executor, "_errand_task", AsyncMock(side_effect=uncertain)) as execute:
            first = (await host.phone_task("发送本次消息", "send_message", recipient="recipient-a",
                principal_id="owner", job_id=original_id)).structuredContent
            await host.executor._jobs[original_id]["task"]
            original = (await host.phone_status("owner", original_id)).structuredContent
            self.assertEqual(original["status"]["state"], "unknown")
            with patch.object(host.executor, "PHONE_PROVIDER", "agentbay"):
                repeated = (await host.phone_task("发送本次消息", "send_message", recipient="recipient-a",
                    principal_id="owner", job_id=new_id, repeat=True)).structuredContent
            Draft202012Validator(SCHEMA).validate(repeated)
            self.assertEqual(repeated["status"]["state"], "unknown")
            self.assertEqual(repeated["status"]["reason_code"], "reconciliation_required")
            self.assertEqual(repeated["next"]["retry"], "after_check")
            self.assertEqual(repeated["next"]["waiting_detail"], original_id)
            self.assertIn(original_id, [item["text"] for item in repeated["content"]])
            for snapshot in (first, original, repeated):
                self.assertEqual(json.loads(next(item["text"] for item in snapshot["content"] if item["key"] == "执行后端"))["provider"], "fake")
            self.assertNotIn("job", repeated)
            self.assertEqual(execute.await_count, 1)
            self.assertFalse(any(Path(self.tmp.name).glob(new_id + ".*")))
            current = (await host.phone_status("owner", original_id)).structuredContent
            self.assertEqual(current["job"], original["job"])
            self.assertGreater(original["job"]["revision"], first["job"]["revision"])

    async def test_batch_facts_survive_spool_lifecycle_without_proving_business_effects(self):
        class Interrupted(BaseException):
            pass
        for number, ending in enumerate(("completed", "input_unknown", "interrupted"), 1):
            with self.subTest(ending=ending):
                jid = f"job-{number:012x}"
                release, published = asyncio.Event(), asyncio.Event()
                prior_fact = {"key": "动作批次 1", "text": json.dumps({"batch": 1, "completed": 2,
                    "total": 2, "stopped_at": None, "phase": "after", "reason": "completed", "detail": ""}),
                    "provenance": "observed"}
                progress_fact = {"key": "动作批次 2", "text": json.dumps({"batch": 2, "completed": 6,
                    "total": 20, "stopped_at": 7, "phase": "input", "reason": "in_progress", "detail": ""}),
                    "provenance": "observed"}
                final_fact = progress_fact if ending == "interrupted" else {
                    **progress_fact, "text": json.dumps({"batch": 2,
                        "completed": 20 if ending == "completed" else 6, "total": 20,
                        "stopped_at": None if ending == "completed" else 7,
                        "phase": "after" if ending == "completed" else "input",
                        "reason": "completed" if ending == "completed" else "action_failed",
                        "detail": "" if ending == "completed" else "input result unknown"})}
                async def task(**args):
                    host.executor._jobs[jid].update(state="running", phone_started_at=host.executor._now())
                    host.executor._record_batch(prior_fact)
                    host.executor._record_batch(progress_fact)
                    published.set()
                    await release.wait()
                    if ending == "interrupted":
                        raise Interrupted()
                    host.executor._record_batch(final_fact)
                    return {"success": ending == "completed", "answer": "synthetic batch outcome"}
                with patch.object(host.executor, "_errand_task", task):
                    first = (await host.phone_task(f"synthetic batch {ending}", "purchase_errand",
                        principal_id="owner", job_id=jid)).structuredContent
                    work = host.executor._jobs[jid]["task"]
                    await asyncio.wait_for(published.wait(), 5)
                    progress = (await host.phone_status("owner", jid)).structuredContent
                    self.assertEqual(progress["status"]["state"], "running")
                    release.set()
                    if ending == "interrupted":
                        with self.assertRaises(Interrupted):
                            await work
                        os.close(host.executor._jobs[jid]["lease_fd"])  # Process exit releases the executor lease.
                        host.executor._jobs.clear()
                        host.executor._recover_interrupted()
                    else:
                        await work
                    final = (await host.phone_status("owner", jid)).structuredContent
                self.assertLess(first["job"]["revision"], progress["job"]["revision"])
                self.assertLess(progress["job"]["revision"], final["job"]["revision"])
                for body, fact in ((progress, progress_fact), (final, final_fact)):
                    Draft202012Validator(SCHEMA, format_checker=FormatChecker()).validate(body)
                    self.assertEqual([item for item in body["content"] if item["key"] == fact["key"]], [fact])
                    self.assertEqual([item for item in body["content"] if item["key"] == prior_fact["key"]], [prior_fact])
                    self.assertEqual(body["effects"], [])
                    self.assertEqual(body["values"], [])
                self.assertEqual(final["status"]["state"], "unknown")
                self.assertEqual(final["next"]["retry"], "after_check")
                self.assertEqual(final["next"]["check_with"], "phone_check")
                if ending == "interrupted":
                    self.assertEqual(final["status"]["reason_code"], "interrupted")

    async def test_model_refusal_reaches_the_job_receipt_with_its_observed_cause(self):
        refused = {"success": False, "steps": None, **host.executor._refusal(
            "thorough", [("api.siliconflow.cn", 402)], "Error: Error code: 402 - fixture")}
        with patch.object(host.executor, "_errand_task", AsyncMock(return_value=refused)):
            started = (await host.phone_task("查三家店的价格", "read", principal_id="owner", app="千问",
                                             tier="thorough")).structuredContent
            jid = started["job"]["id"]
            await host.executor._jobs[jid]["task"]
            result = await host.phone_status("owner", jid)
        body = result.structuredContent
        Draft202012Validator(SCHEMA).validate(body)
        self.assertEqual(result.content[0].text, "failed PHONE_MODEL_REFUSED")
        self.assertEqual(body["status"]["reason_code"], "PHONE_MODEL_REFUSED")
        self.assertEqual([(fact["key"], fact["provenance"]) for fact in body["content"]],
                         [("模型服务", "observed"), ("执行手机读取", "observed"), ("执行后端", "observed")])
        backend = next(fact for fact in body["content"] if fact["key"] == "执行后端")
        self.assertEqual(json.loads(backend["text"])["provider"], "fake")
        self.assertIn("thorough 档模型服务 api.siliconflow.cn 返回 HTTP 402", body["content"][0]["text"])
        self.assertEqual(body["effects"], [])

    async def test_mac_failure_and_login_reach_phone_status(self):
        from model_settings_fixture import no_wire_transports, resolve

        @contextlib.asynccontextmanager
        async def unavailable(*args, **kwargs):
            raise failure
            yield

        cases = [(host.executor.mac_android.Unavailable("安卓网络启动失败"), "failed", "PHONE_MAC_UNAVAILABLE", "安卓网络启动失败"),
                 (host.executor._AppLoginRequired("千问"), "waiting", "APP_LOGIN_REQUIRED", "显示手机画面")]
        for number, (failure, state, reason, message) in enumerate(cases):
            with self.subTest(reason=reason), patch.object(host.executor, "PHONE_PROVIDER", "mac-android"), \
                 patch.object(host.executor.mac_android, "request", return_value=(
                     {"device_id": "mac-fixture"}, {"status": "unavailable", "state": "stopped"})), \
                 patch.object(host.executor, "_resolve_models", resolve), \
                 patch.object(host.executor, "_model_transports", no_wire_transports), \
                 patch.object(host.executor, "prepare_ocr", return_value=None), \
                 patch.object(host.executor, "_errand", unavailable):
                started = (await host.phone_task(f"打开千问 {number}", "read_app", principal_id="owner", app="千问")).structuredContent
                jid = started["job"]["id"]
                await host.executor._jobs[jid]["task"]
                body = (await host.phone_status("owner", jid)).structuredContent
            Draft202012Validator(SCHEMA).validate(body)
            self.assertEqual(body["status"]["state"], state)
            self.assertEqual(body["status"]["reason_code"], reason)
            self.assertTrue(any(message in fact["text"] for fact in body["content"]))

    async def test_finished_job_remains_readable_after_mac_disconnects(self):
        observed = {"key": "天气", "text": "明天晴", "provenance": "observed"}
        with patch.object(host.executor, "PHONE_PROVIDER", "mac-android"), \
             patch.object(host.executor.mac_android, "request", return_value=(
                 {"device_id": "mac-fixture"}, {"status": "unavailable", "state": "stopped"})), \
             patch.object(host.executor, "_errand_task", AsyncMock(return_value={
                 "success": True, "answer": "明天晴", "observed_content": [observed]})):
            started = (await host.phone_task("查天气", "read_app", principal_id="owner", app="千问")).structuredContent
            jid = started["job"]["id"]
            await host.executor._jobs[jid]["task"]
            with patch.object(host.executor.mac_android, "request", side_effect=host.executor.mac_android.Unavailable()):
                result = (await host.phone_status("owner", jid)).structuredContent
                listing = (await host.phone_status("owner")).structuredContent
        self.assertEqual(result["status"]["state"], "succeeded")
        self.assertIn(observed, result["content"])
        self.assertEqual(listing["jobs"][0]["job"]["id"], jid)
        self.assertIn({"key": "status", "text": "unavailable", "provenance": "observed"}, listing["content"])

    async def test_unknown_payment_blocks_every_mutation_before_driver(self):
        owner = {"principal_id": "owner", "app": "千问", "of_job": "job-0123456789ab", "intent_id": "pi-unknown"}
        with patch.object(host.payment, "unresolved", return_value=owner):
            for name in ("phone_task", "phone_start", "phone_restore_apps", "phone_save_apps", "phone_close"):
                with self.subTest(tool=name), patch.object(host.executor, name, AsyncMock()) as call:
                    result = await host.invoke(name, {"principal_id": "owner"})
                    self.assertEqual(result.structuredContent["status"]["state"], "unknown")
                    self.assertEqual(result.structuredContent["next"]["waiting_detail"], owner["of_job"])
                    call.assert_not_called()

    async def test_disconnect_is_unknown(self):
        with patch.object(host.executor, "phone_status", AsyncMock(side_effect=ConnectionError)):
            result = await host.phone_status("owner")
        self.assertEqual(result.structuredContent["status"]["state"], "unknown")
        self.assertEqual(result.structuredContent["next"]["retry"], "allowed")
        self.assertNotIn("job", result.structuredContent)

    async def test_missing_runtime_resource_is_unknown_with_the_local_cause(self):
        with patch.object(host.executor, "_errand_task", AsyncMock(side_effect=FileNotFoundError("fixture prompt"))):
            first = await host.phone_task("读取页面", "read", principal_id="owner")
            jid = first.structuredContent['job']['id']
            await host.executor._jobs[jid]['task']
            result = (await host.phone_status("owner", jid)).structuredContent
        self.assertEqual(result['status']['state'], 'unknown')
        self.assertEqual(result['status']['reason_code'], 'PHONE_LOCAL_RESOURCE_UNAVAILABLE')
        self.assertEqual(result['next']['retry'], 'after_check')

    async def test_unreadable_lineage_cannot_block_reading_an_existing_job(self):
        jid = "job-0123456789ab"
        Path(self.tmp.name, jid + ".invalid.json").write_text("{}")
        body = receipts.receipt("failed", job={"id": jid, "revision": 7})
        with patch.object(host.executor, "phone_status", AsyncMock(return_value={
                "jobs": [{"job_id": jid, "capability_receipt": body}]})) as read, \
             patch.object(host.payment, "start_check") as start:
            result = await host.phone_status("owner", jid)
        self.assertEqual(result.structuredContent, body)
        read.assert_awaited_once_with(principal_id="owner", job_id=jid, context=None)
        start.assert_not_called()

    async def test_unresolved_job_record_is_unknown_in_status(self):
        jid = "job-0123456789ab"
        for suffix, data, code in (("running", {"job_id": jid, "principal_id": "owner"}, "ERRAND_RUNNING_UNRESOLVED"),
                                   ("invalid", {}, "ERRAND_TERMINAL_UNREADABLE")):
            with self.subTest(suffix=suffix):
                path = Path(self.tmp.name, f"{jid}.{suffix}.json")
                path.write_text(json.dumps(data))
                body = (await host.phone_status("owner", jid)).structuredContent
                self.assertEqual((body["status"]["state"], body["status"]["reason_code"]), ("unknown", code))
                self.assertEqual(body["next"]["retry"], "allowed")
                path.unlink()
        invalid = (await host.phone_status("owner", "invalid-job")).structuredContent
        self.assertEqual((invalid["status"]["state"], invalid["status"]["reason_code"]), ("failed", "PHONE_INPUT_INVALID"))

    async def test_lineage_io_failure_does_not_prevent_status_or_start_work(self):
        with patch.object(host.payment, "unresolved", side_effect=OSError("fixture unavailable")), \
             patch.object(host.executor, "phone_status", AsyncMock(return_value={"jobs": []})) as read, \
             patch.object(host.payment, "start_check") as start:
            await host.phone_status("owner")
        read.assert_awaited_once()
        start.assert_not_called()

    async def test_cancel_is_principal_scoped(self):
        host.executor._jobs.update({"job-0123456789ab": {"principal_id": "other", "state": "running"}})
        with patch.object(host.executor, "phone_cancel", AsyncMock()) as cancel, \
             patch.object(host.payment, "unresolved", side_effect=ValueError("unreadable")):
            result = (await host.phone_cancel("owner", "job-0123456789ab")).structuredContent
        cancel.assert_not_called()
        self.assertEqual(result["status"]["state"], "unknown")
        raw = await host.executor.phone_cancel(job_id="job-0123456789ab", principal_id="owner")
        self.assertEqual(raw, {"stopped": [], "answer": "执行手机上没有正在办的任务。"})

    async def test_targeted_cancel_after_restart_preserves_persisted_terminal(self):
        jid = "job-0123456789ab"
        terminal = receipts.receipt("succeeded", job={"id": jid, "revision": 9},
            content=[{"key": "执行后端", "text": '{"provider": "agentbay"}', "provenance": "observed"}])
        Path(self.tmp.name, jid + ".delivered.json").write_text(json.dumps({
            "job_id": jid, "principal_id": "owner", "app": "千问", "task": "读取订单",
            "success": True, "terminal_reason": "completed", "answer": "done",
            "finished_at": "2026-10-24T01:00:01.000Z", "receipt_revision": 9,
            "backend": {"provider": "agentbay"}, "capability_receipt": terminal}))
        with patch.object(host.executor, "phone_cancel", AsyncMock()) as cancel:
            result = (await host.phone_cancel("owner", jid)).structuredContent
        self.assertEqual(result, terminal)
        self.assertEqual(result["job"]["revision"], 9)
        cancel.assert_not_called()
        other = (await host.phone_cancel("other", jid)).structuredContent
        self.assertEqual(other["status"]["state"], "unknown")
        self.assertNotIn("job", other)

    async def test_targeted_cancel_missing_job_is_unknown_not_ready(self):
        jid = "job-0123456789ab"
        with patch.object(host.executor, "phone_cancel", AsyncMock()) as cancel:
            result = (await host.phone_cancel("owner", jid)).structuredContent
        self.assertEqual(result["status"]["state"], "unknown")
        self.assertEqual(result["jobs"], [])
        self.assertNotIn("job", result)
        self.assertEqual(result["next"]["check_with"], "phone_check")
        cancel.assert_not_called()

    async def test_unscoped_cancel_route_is_rejected(self):
        jid = "job-0123456789ab"
        with self.assertRaisesRegex(ValueError, "ERRAND_PRINCIPAL_REQUIRED"):
            await host.executor.phone_cancel(job_id=jid)
        with self.assertRaisesRegex(ValueError, "ERRAND_PRINCIPAL_REQUIRED"):
            await host.phone_cancel("", jid)

    async def test_unscoped_cancel_stops_waiting_job_without_executing_phone_action(self):
        # 11-08: an agent's own cancel was reported to the owner as his wish. The platform injects the stop source;
        # the model's owner_requested is consumed by the gateway and never decides it.
        for owner_stop, reason in ((False, "cancelled_by_agent"), (True, "cancelled_by_user")):
            lease, queued, acted = asyncio.Lock(), asyncio.Event(), asyncio.Event()
            await lease.acquire()

            async def wait_for_phone(**_):
                queued.set()
                async with lease:
                    acted.set()
                return {"success": True, "answer": "should not execute"}

            with self.subTest(owner_stop=owner_stop), patch.object(host.executor, "_errand_task", wait_for_phone):
                started = (await host.phone_task(f"排队中的只读核对{reason}", "read_app", app="千问",
                                                 principal_id="owner")).structuredContent
                jid = started["job"]["id"]
                work = host.executor._jobs[jid]["task"]
                await asyncio.wait_for(queued.wait(), 1)
                self.assertEqual(host.executor._jobs[jid]["state"], "waiting")
                try:
                    stopped = (await asyncio.wait_for(host.phone_cancel("owner", owner_requested=not owner_stop, owner_stop=owner_stop), 1)).structuredContent
                finally:
                    lease.release()
                    await asyncio.wait_for(work, 1)

                self.assertEqual((stopped["job"]["id"], stopped["status"]["state"]), (jid, "cancelled"))
                self.assertFalse(acted.is_set())
                terminal = json.loads(Path(self.tmp.name, jid + ".done.json").read_text())
                self.assertEqual((terminal["success"], terminal["terminal_reason"]), (False, reason))

    async def test_pending_cancel_keeps_the_original_job_snapshot(self):
        jid = "job-0123456789ab"
        body = receipts.receipt("running", job={"id": jid, "revision": 4})
        host.executor._jobs[jid] = {"principal_id": "owner", "state": "stopping", "capability_receipt": body}
        with patch.object(host.executor, "phone_cancel", AsyncMock()):
            result = await host.phone_cancel("owner", jid)
        self.assertEqual(result.structuredContent["job"], {"id": jid, "revision": 4})
        self.assertEqual(result.structuredContent["status"]["state"], "running")

    async def test_queued_operation_rechecks_payment_under_the_phone_lease(self):
        record = {"job_id": "job-0123456789ab", "principal_id": "owner", "app": "千问",
                  "payment_intent": "pi-unknown", "phone_started_at": "2026-10-24T01:00:00Z", "payment_outcome": "unknown",
                  "finished_at": "2026-10-24T01:00:01.000Z", "task": "synthetic order", "success": False,
                  "answer": "unknown", "delivery_failure": {"error_code": "REPORT_FAILED"}}
        Path(self.tmp.name, record["job_id"] + ".delivered.json").write_text(json.dumps(record))
        job = {"principal_id": "owner", "goal": "下一项操作", "app": "淘宝", "state": "waiting", "tier": "fast"}
        host.executor._jobs["job-ffffffffffff"] = job
        token = host.executor._job_id.set("job-ffffffffffff")
        @contextlib.asynccontextmanager
        async def lease(*args):
            yield
        try:
            with patch.object(host.executor, "_device_lease", lease), patch.object(host.executor, "_online") as online:
                with self.assertRaises(host.payment.OrderCheckRequired):
                    async with host.executor._errand(None, None):
                        self.fail("an unknown payment reached the phone")
                online.assert_not_called()
        finally:
            host.executor._job_id.reset(token)

    async def test_targeted_payment_check_reads_only_the_bound_order_without_an_agent(self):
        owner = {"principal_id": "owner", "app": "千问", "of_job": "job-0123456789ab", "intent_id": "pi-unknown",
                 "binding": {"order_id": "private-order", "payee": "fixture", "amount_fen": 1660,
                             "order_namespace": "fixture", "item_identity": [["item", "fixture"]]}}
        host.executor._jobs["job-ffffffffffff"] = {"payment_owner": owner}
        token = host.executor._job_id.set("job-ffffffffffff")
        @contextlib.asynccontextmanager
        async def lease(latitude, longitude, payment_intent=None, *, continuation=False, ocr=None):
            self.assertEqual((latitude, longitude, payment_intent), (None, None, None))
            self.assertTrue(continuation)
            self.assertIsNone(ocr)
            yield
        screen = SimpleNamespace(reconciliation=lambda bound: {"state": "unpaid" if bound.order_id == "private-order" else "unknown"})
        try:
            with patch.object(host.executor, "_errand", lease), patch.object(host.executor, "_driver", AsyncMock()), \
                 patch.object(host.executor, "_payment_screen", AsyncMock(return_value=screen)), \
                 patch.object(host.executor, "_agent", AsyncMock()) as agent:
                result = await host.payment.check_order(host.executor, {"check_owner": owner})
                self.assertEqual(result["payment_observation"], {"state": "unpaid"})
                agent.assert_not_called()
        finally:
            host.executor._job_id.reset(token)

    async def test_report_retirement_cannot_erase_an_unknown_payment(self):
        record = {"job_id": "job-0123456789ab", "principal_id": "owner", "app": "千问",
                  "payment_intent": "pi-unknown", "phone_started_at": "2026-10-24T01:00:00Z", "payment_outcome": "unknown",
                  "finished_at": "2026-10-24T01:00:01.000Z", "task": "synthetic order", "success": False,
                  "answer": "unknown", "delivery_failure": {"error_code": "REPORT_FAILED"}}
        for state in ("done", "notified", "delivered", "delivery-failed", "invalid"):
            path = Path(self.tmp.name, record["job_id"] + "." + state + ".json")
            path.write_text(json.dumps(record))
            self.assertEqual(host.payment.unresolved(host.executor, "owner")["of_job"], record["job_id"])
            path.unlink()

    async def test_unreadable_retired_spool_does_not_become_a_failed_payment_or_allow_a_new_operation(self):
        Path(self.tmp.name, "job-0123456789ab.invalid.json").write_text("{")
        with patch.object(host.executor, "phone_start", AsyncMock()) as start:
            result = await host.phone_start("owner")
            self.assertEqual(result.structuredContent["status"]["state"], "waiting")
            self.assertEqual(result.structuredContent["next"]["waiting_on"], "owner")
            self.assertEqual(result.structuredContent["next"]["retry"], "after_check")
            start.assert_not_called()

    async def test_malformed_nonpayment_quarantine_follows_the_lineage_authority(self):
        Path(self.tmp.name, "job-0123456789ab.invalid.json").write_text(json.dumps({
            'principal_id': 'owner', 'job_id': 'job-0123456789ab', 'app': '千问',
            'answer': 'synthetic failed read', 'payment_owner': None, 'phone_started_at': None}))
        self.assertIsNone(host.payment.unresolved(host.executor, 'owner'))

    async def test_possible_payment_quarantine_requests_one_stable_owner_check_without_execution(self):
        jid = 'job-0123456789ab'
        Path(self.tmp.name, jid + '.invalid.json').write_text(json.dumps({
            'principal_id': 'owner', 'job_id': jid, 'payment_intent': 'pi-fixture'}))
        with patch.object(host.executor, 'phone_start', AsyncMock()) as start:
            first = (await host.phone_start('owner')).structuredContent
            second = (await host.phone_start('owner')).structuredContent
        self.assertEqual(first, second)
        self.assertEqual(first['status']['state'], 'waiting')
        self.assertEqual(first['next']['waiting_on'], 'owner')
        self.assertEqual(first['effects'], [])
        self.assertEqual(first['next']['retry'], 'after_check')
        start.assert_not_called()
        with patch.object(host.executor, 'phone_status', AsyncMock(return_value={'jobs': []})) as read:
            await host.phone_status('owner', jid)
        read.assert_awaited_once()

    async def test_malformed_present_payment_intent_is_not_proof_of_no_payment(self):
        path = Path(self.tmp.name, 'job-0123456789ab.invalid.json')
        for intent in [None, '', False, 0, [], {}]:
            with self.subTest(intent=intent):
                path.write_text(json.dumps({'payment_intent': intent}))
                with patch.object(host.executor, 'phone_start', AsyncMock()) as start:
                    body = (await host.phone_start('owner')).structuredContent
                self.assertEqual(body['status']['state'], 'waiting')
                self.assertEqual(body['next']['waiting_on'], 'owner')
                start.assert_not_called()

    async def test_payment_check_cannot_create_an_unbound_executor_job(self):
        owner = {"principal_id": "owner", "app": "千问", "of_job": "job-0123456789ab", "intent_id": "pi-unknown"}
        with patch.object(host.payment, "unresolved", return_value=owner), patch.object(host.executor, "_start") as start:
            result = await host.phone_check("owner", owner["of_job"])
            self.assertEqual(result.structuredContent["status"]["reason_code"], "PAYMENT_CHECK_BINDING_REQUIRED")
            start.assert_not_called()

    async def test_payment_check_uses_platform_job_origin_and_selfcheck_lineage(self):
        owner = {"principal_id": "owner", "app": "千问", "of_job": "job-0123456789ab", "intent_id": "pi-unknown"}
        jid = "job-ffffffffffff"
        def create(job, *args, task_type=None):
            host.executor._jobs[job] = {}
        with patch.object(host.executor, "_same_errand", return_value=None), \
             patch.object(host.executor, "_start", side_effect=create) as start, \
             patch.object(host.executor, "_write_running"):
            self.assertEqual(host.payment.start_check(host.executor, owner, jid, "d:trusted", self_check_of="source:0"), jid)
        self.assertEqual(start.call_args.args[3:], ("owner", "d:trusted", "source:0"))


if __name__ == "__main__":
    unittest.main()
