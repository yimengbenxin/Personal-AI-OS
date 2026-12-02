"""Offline official CLI boundary, manifest, receipt and booking handoff contracts."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

import jsonschema

from capability.packages.flyai.server import server
from capability.packages.flyai.fake import server as fake

ROOT = Path(__file__).resolve().parents[4]
PACKAGE = Path(__file__).resolve().parents[1]


class Host:
    def add(self, name, function, schema, description):
        self.name, self.call, self.schema = name, function, schema


class Contract(unittest.TestCase):
    def test_agent_plugin_manifest_and_unmodified_receipt_contract(self):
        manifest = json.loads((PACKAGE / "plugin.json").read_text())
        ext = manifest["extensions"]["ai.yimi.capability"]
        for schema, body in (("upstream/plugin-1.0.0.schema.json", manifest),
                             ("manifest.v1.schema.json", ext)):
            jsonschema.validate(body, json.loads((ROOT / "capability/contracts" / schema).read_text()))
        self.assertEqual(ext["tools"]["flyai_search"]["effect"], "observe")
        self.assertEqual(ext["network"]["egress"], ["a.feizhu.com"])
        pinned = json.loads((PACKAGE / "package.json").read_text())
        self.assertEqual(pinned["dependencies"]["@fly-ai/flyai-cli"], "1.0.16")
        host = Host()
        server.register(host)
        self.assertEqual(host.name, "flyai_search")
        with mock.patch.object(server, "CLI", Path("/nonexistent/flyai")):
            record = host.call("search-flight", {"origin": "北京"})
        jsonschema.validate(record,
            json.loads((ROOT / "capability/contracts/receipt.v1.schema.json").read_text()))

    def test_real_cli_uses_requested_official_operation_and_exposes_only_returned_booking_url(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "flyai"
            binary.touch()
            data = {"status": 0, "message": "success", "data": {"itemList": [
                {"adultPrice": "¥688", "jumpUrl": "https://h5.m.taobao.com/travel/id-1", "flight": "fixture"},
                {"adultPrice": "¥720", "jumpUrl": "https://untrusted.example/checkout", "flight": "fixture2"},
                {"adultPrice": "¥740", "flight": "fixture3"}]}}
            with mock.patch.object(server, "CLI", binary), \
                 mock.patch.object(server.subprocess, "run", return_value=subprocess.CompletedProcess(
                     [], 0, json.dumps(data, ensure_ascii=False), "")) as invoke:
                result = server.query("search-flight", {"origin": "北京", "destination": "上海",
                                                         "dep_date": "2026-11-12", "sort_type": 3})
            command = invoke.call_args.args[0]
            self.assertEqual(command, [str(binary), "search-flight", "--origin", "北京",
                                       "--destination", "上海", "--dep-date", "2026-11-12",
                                       "--sort-type", "3"])
            self.assertEqual(result["status"]["state"], "succeeded")
            self.assertEqual(result["effects"], [])
            self.assertIn("¥688", result["content"][0]["text"])
            self.assertIn("¥740", result["content"][0]["text"])
            self.assertNotIn("https://untrusted.example", json.dumps(result))
            self.assertEqual(json.loads(result["content"][1]["text"]),
                             [{"index": 0, "url": "https://h5.m.taobao.com/travel/id-1"}])
            self.assertNotIn("payment", " ".join(command))
            self.assertNotIn("passenger", " ".join(command))

    def test_hotel_detail_url_and_unlinked_offer_come_only_from_the_current_cli_result(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "flyai"
            binary.touch()
            actual = {"status": 0, "data": {"itemList": [
                {"name": "候选酒店甲", "price": "¥530",
                 "detailUrl": "https://hotel.fliggy.com/booking/abc"},
                {"name": "候选酒店乙", "price": "¥420"}]}}
            with mock.patch.object(server, "CLI", binary), \
                 mock.patch.object(server.subprocess, "run", return_value=subprocess.CompletedProcess(
                     [], 0, json.dumps(actual, ensure_ascii=False), "")):
                result = server.query("search-hotel", {"dest_name": "杭州", "sort": "price_asc"})
        self.assertEqual(result["status"]["state"], "succeeded")
        self.assertIn("候选酒店乙", result["content"][0]["text"])
        self.assertIn("¥420", result["content"][0]["text"])
        self.assertEqual(json.loads(result["content"][1]["text"]),
                         [{"index": 0, "url": "https://hotel.fliggy.com/booking/abc"}])

    def test_failed_or_missing_official_service_never_returns_a_synthetic_offer(self):
        with mock.patch.object(server.subprocess, "run") as run:
            self.assertEqual(server.query("create-order", {})["status"]["reason_code"], "FLYAI_OPERATION_NOT_ALLOWED")
            self.assertEqual(server.query("search-flight", {"origin": "杭州", "not_an_option": "x"})
                             ["status"]["reason_code"], "FLYAI_ARGUMENTS_INVALID")
            run.assert_not_called()
        with mock.patch.object(server, "CLI", Path("/nonexistent/flyai")):
            self.assertEqual(server.query("search-train", {"origin": "上海"})
                             ["status"]["reason_code"], "FLYAI_CLI_NOT_INSTALLED")
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "flyai"
            binary.touch()
            for exit_code, output, code in ((1, "", "FLYAI_OFFICIAL_SERVICE_FAILED"),
                                            (0, "not-json", "FLYAI_RESPONSE_UNRECOGNIZED"),
                                            (0, '{"status":400,"data":{}}', "FLYAI_OFFICIAL_SERVICE_FAILED")):
                with self.subTest(code=code), mock.patch.object(server, "CLI", binary), \
                     mock.patch.object(server.subprocess, "run", return_value=subprocess.CompletedProcess(
                         [], exit_code, output, "")):
                    body = server.query("search-hotel", {"dest_name": "杭州"})
                    self.assertEqual(body["status"]["reason_code"], code)
                    self.assertEqual(body["status"]["state"], "failed")
                    self.assertEqual(body["content"], [])

    def test_fake_is_isolated_and_never_used_by_real_package(self):
        with mock.patch.object(server, "CLI", Path("/nonexistent/flyai")):
            real = server.query("search-flight", {"origin": "北京"})
        fake_result = fake.query("search-flight", {"origin": "北京"})
        self.assertEqual(real["status"]["state"], "failed")
        self.assertEqual(fake_result["status"]["state"], "succeeded")
        self.assertIn('"fixture":true', fake_result["content"][0]["text"])


if __name__ == "__main__":
    unittest.main()
