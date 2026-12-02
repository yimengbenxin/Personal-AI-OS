"""Learn only verified navigation, persist no task text, and never resume an interrupted action."""
import json
from pathlib import Path
import re
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))
from capability.packages.phone.server import receipts
from capability.packages.phone.server.routes import RouteSession


class Routes(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.data = Path(self.folder.name)
        self.package, self.versions = "fixture.app", {"fixture.app": "42"}

    def session(self, *, data=None, package=None, task_type="purchase_errand"):
        return RouteSession(data or self.data, package or self.package, task_type)

    def calls(self, count=3, *, package=None, private=None):
        private = private or ["fixture recipient", "fixture address", "13900000123", "32.70元", "887601",
                              "上一位收件人：示例乙，旧订单号 PRIVATE-928"]
        calls = []
        for index in range(count):
            def page(number):
                return {"package": package or self.package, "exact": [f"page{number}", *private],
                        "indexed": {str(index + 1): private[2]}, "bounds": {str(index + 1): "0,0,10,10"}}
            parameters = {"index": index + 1, "expect": {"before": page(index), "after": page(index + 1)}}
            if index == 0:
                parameters["text"] = private[2]
            calls.append(SimpleNamespace(name="type" if index == 0 else "click", parameters=parameters))
        return calls

    def verified(self):
        return receipts.project({"success": True, "task_type": "purchase_errand", "payment_outcome": "paid"},
                                job_id="job-fixture", revision=1)

    def learn(self, *, count=3, package=None, task_type="purchase_errand", version="42"):
        session = self.session(package=package, task_type=task_type)
        calls = self.calls(count, package=package)
        session.record(calls, {package or self.package: version}, count, "completed")
        session.finish(self.verified())
        return calls

    def suggested(self, session=None, versions=None):
        text = (session or self.session()).suggest(versions or self.versions)
        return json.loads(text.split("\n", 1)[1]) if text else None

    def test_only_verified_business_success_learns_after_the_terminal_receipt(self):
        fact = dict(kind="physical", target="fixture", action="fixture business effect", verification="verified",
                    evidence="independently read fixture screen", ref=None)
        records = [
            (dict(success=True, observed_content=[dict(key="动作批次 1", text="completed=3", provenance="observed")],
                  partial_findings={"verified": ["model claimed verification"]}), False),
            (dict(success=True, task_type="read_app"), False),
            (dict(success=True, effect_evidence=[{**fact, "verification": "service_ack"}]), False),
            (dict(success=True, effect_evidence=[fact, {**fact, "verification": "not_verified"}]), False),
            (dict(success=True, effect_evidence=[{**fact, "kind": "workspace"}]), False),
            (dict(success=True, effect_evidence=[{**fact, "kind": "observe"}]), False),
            (dict(success=True, effect_evidence=[{**fact, "evidence": ""}]), False),
            (dict(success=False, terminal_reason="interrupted", effect_evidence=[fact]), False),
            (dict(success=True, payment_outcome="paid"), True),
        ]
        for index, (record, eligible) in enumerate(records):
            with self.subTest(record=record):
                data = self.data / str(index)
                session = self.session(data=data)
                session.record(self.calls(), self.versions, 3, "completed")
                self.assertFalse(data.exists(), "completed actions alone must not write a route")
                body = receipts.project({"task_type": "purchase_errand", **record}, job_id="job-fixture", revision=1)
                session.finish(body)
                self.assertEqual(bool(self.session(data=data).suggest(self.versions)), eligible)

    def test_persisted_routes_replace_every_text_value_and_reject_unfilled_slots(self):
        private = ["收件人示例甲", "测试市隐私路321号", "13988887777", "￥735.19", "994273", "聊天旧内容 SECRET-INCIDENTAL"]
        session = self.session()
        calls = self.calls(private=private)
        calls[0].parameters['expect']['before'].update(present=[private[0]], gone=['PRIVATE-GONE'], reject=['PRIVATE-REJECT'])
        session.record(calls, self.versions, 3, "completed")
        body = self.verified()
        body["effects"][0]["evidence"] = "PRIVATE-VERIFICATION-REFERENCE"
        session.finish(body)
        persisted = "\n".join(path.name + path.read_text() for path in self.data.iterdir())
        for value in private + ["PRIVATE-VERIFICATION-REFERENCE", "PRIVATE-GONE", "PRIVATE-REJECT", "job-fixture", "page0"]:
            self.assertNotIn(value, persisted)
        steps = self.suggested()
        self.assertEqual(steps[0]["parameters"]["text"], steps[0]["parameters"]["expect"]["before"]["indexed"]["1"])
        with self.assertRaisesRegex(ValueError, "ROUTE_SLOT_UNBOUND"):
            session.validate(steps)
        replacement = lambda match: "current-task-value-" + match[1]
        rebound = json.loads(re.sub(r"\$\{s(\d+)\}", replacement, json.dumps(steps)))
        session.validate(rebound)
        for path in self.data.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        for field in ('tool', 'parameter', 'page', 'index', 'bounds'):
            with self.subTest(private_key=field):
                calls = self.calls(private=private)
                before = calls[0].parameters['expect']['before']
                if field == 'tool':
                    calls[0].name = private[0]
                elif field == 'parameter':
                    calls[0].parameters[private[0]] = private[1]
                elif field == 'page':
                    before[private[0]] = private[1]
                elif field == 'index':
                    before['indexed'] = {private[0]: private[1]}
                else:
                    before['bounds']['1'] = private[1]
                data = self.data / field
                rejected = self.session(data=data)
                rejected.record(calls, self.versions, 3, 'completed')
                rejected.finish(self.verified())
                self.assertFalse(data.exists(), 'unexpected free-text keys must never enter route storage')

    def test_package_version_and_task_scope_expire_old_versions_without_replay(self):
        self.learn()
        self.learn(task_type="file_edit")
        self.learn(package="other.fixture")
        self.assertIsNotNone(self.suggested())
        self.assertIsNone(self.suggested(self.session(task_type="send_message")))
        self.assertIsNone(self.suggested(versions={self.package: "43"}))
        self.assertIsNone(self.suggested())
        self.assertIsNone(self.suggested(self.session(task_type="file_edit")))
        self.assertIsNotNone(self.suggested(self.session(package="other.fixture"), {"other.fixture": "42"}))
        self.learn(version="43")
        self.assertIsNotNone(self.suggested(versions={self.package: "43"}))

    def test_two_consecutive_replay_failures_survive_restart_and_success_resets_them(self):
        calls = self.learn()
        def attempt(reason, completed):
            session = self.session()
            self.assertIsNotNone(self.suggested(session))
            session.record(calls, self.versions, completed, reason)
            self.assertIsNone(self.suggested(session), "the same task must not be offered the attempted route again")
            return session
        attempt("unexpected_element", 1)
        attempt("completed", 3)  # Verified page checks reset the route streak; this is not business proof.
        attempt("action_failed", 1)
        last = attempt("unexpected_target", 1)
        last.finish(self.verified())
        self.assertIsNone(self.suggested(), "a failed attempt cannot be reactivated by task success")

    def test_checkpoints_store_only_the_verified_prefix_and_interruptions_do_not_invalidate(self):
        calls = self.learn()
        for reason in ("checkpoint", "new_message", "cancelled"):
            session = self.session()
            self.assertIsNotNone(self.suggested(session))
            session.record(calls, self.versions, 0, reason)
        session = self.session()
        self.assertIsNotNone(self.suggested(session))
        session.record(calls, self.versions, 3, "completed")
        session.record(calls, self.versions, 2, "checkpoint")
        session.finish(self.verified())
        steps = self.suggested()
        self.assertEqual(len(steps), 2)
        self.assertEqual([step["parameters"]["index"] for step in steps], [1, 2])

    def test_unverified_or_version_changed_candidates_never_survive_restart(self):
        calls = self.calls()
        session = self.session()
        session.record(calls, self.versions, 3, "completed")
        self.assertIsNone(self.suggested(), "a new process cannot recover unapproved candidates")
        session.finish(receipts.project({"success": False, "terminal_reason": "interrupted"},
                                       job_id="job-fixture", revision=1))
        session.finish(self.verified())
        self.assertIsNone(self.suggested())
        for reason in ("app_version_changed", "observed_upgrade_before_next_plan"):
            with self.subTest(reason=reason):
                session = self.session()
                session.record(calls, self.versions, 3, "completed")
                if reason == "app_version_changed":
                    session.record(calls, self.versions, 1, reason)
                else:
                    session.suggest({self.package: "43"})
                session.finish(self.verified())
                self.assertIsNone(self.suggested())

    def test_storage_failure_preserves_routes_and_disables_only_this_session(self):
        self.learn(count=2)
        original = self.data.joinpath("routes.json").read_bytes()
        session = self.session()
        session.record(self.calls(3), self.versions, 3, "completed")
        with patch("capability.packages.phone.server.routes.os.replace", side_effect=OSError("fixture disk unavailable")):
            with self.assertLogs(level="WARNING") as logs:
                session.finish(self.verified())
        self.assertEqual(logs.output, ["WARNING:root:ROUTE_STORAGE_UNAVAILABLE OSError"])
        self.assertEqual(self.data.joinpath("routes.json").read_bytes(), original)
        self.assertNotIn("13900000123", self.data.joinpath("routes.tmp").read_text())
        with patch("capability.packages.phone.server.routes.os.replace") as write:
            self.assertIsNone(self.suggested(session))
            session.record(self.calls(3), self.versions, 3, "completed")
            session.finish(self.verified())
        write.assert_not_called()
        self.assertEqual(len(self.suggested()), 2)
        self.assertEqual(self.data.joinpath("routes.json").read_bytes(), original)
        with self.assertRaisesRegex(ValueError, "ROUTE_SLOT_UNBOUND"):
            session.validate(self.suggested())
