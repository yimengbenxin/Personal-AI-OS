"""A model service that refuses the account ends the real Mobilerun run with that observed cause, offline."""
import asyncio
import io
import json
import logging
import os
import sys
import tempfile
import unittest
from unittest.mock import patch as patch_settings
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402
from model_settings_fixture import resolve as resolve_settings
from payment_guard import _ScreenImage  # noqa: E402

TREE = """<hierarchy width="1080" height="2400">
  <node package="com.aliyun.tongyi" bounds="[0,0][1080,2400]">
    <node text="闪购" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,2000][540,2080]"/>
  </node>
</hierarchy>"""
WIRE_KEY = "synthetic-vault-key-0"


def _screen():
    image = io.BytesIO()
    Image.new("RGB", (540, 1200), "white").save(image, format="JPEG")
    return _ScreenImage(image.getvalue(), (1080, 2400))


@patch_settings("server._resolve_models", new=resolve_settings)
class ModelRefusal(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.addCleanup(server._jobs.clear)
        self.requests = []
        self.wire_requests = []

    def provider(self, status):
        def respond(request):
            self.requests.append((request.url.host, json.loads(request.content)["model"]))
            self.wire_requests.append(request)
            return httpx.Response(status, json={"error": {"message": f"Bearer {WIRE_KEY} insufficient"}})
        return respond

    async def run_job(self, status, tier="thorough"):
        """The deployed example profiles, the real Mobilerun workflow and the real executor job and spool."""
        from mobilerun_core_local.driver.android import AndroidDriver
        def transport(*_args, **_kwargs):
            def endpoint(request):
                if request.url.host == "settings.invalid":
                    self.assertEqual(request.headers["authorization"], "Bearer offline-service")
                    payload = json.loads(request.content)
                    self.assertEqual(payload["handle"], "handle-0")
                    return httpx.Response(200, json={"key": WIRE_KEY})
                return self.provider(status)(request)
            return httpx.MockTransport(endpoint)

        async def errand(goal, max_steps, payment_intent, app, tier, **_):
            return await server._agent(goal, max_steps, payment_intent, tier, driver=await server._driver(repair=False), app=app)

        with mock.patch.object(server, "SPOOL", self.folder.name), \
             mock.patch.object(server, "PHONE_PROVIDER", ""), \
             mock.patch.object(server, "CONFIG", str(Path(__file__).with_name("mobilerun-config.example.yaml"))), \
             mock.patch.dict(os.environ, {"PAIOS_MODEL_SETTINGS_SERVICE_URL": "http://settings.invalid",
                                           "PAIOS_MODEL_SETTINGS_TOKEN_FILE": str(Path(self.folder.name, "service-token"))}), \
             mock.patch.object(server, "_observation", side_effect=lambda kind: _screen() if kind == "screen" else TREE), \
             mock.patch.object(server, "_observations", SimpleNamespace(size=(1080, 2400))), \
             mock.patch.object(server, "_screen_signs", new=mock.AsyncMock(return_value=set())), \
             mock.patch.object(server, "_signs_after", new=mock.AsyncMock(return_value=set())), \
             mock.patch.object(server, "_errand_task", errand), \
             mock.patch.object(AndroidDriver, "connect", new=mock.AsyncMock()), \
             mock.patch.object(AndroidDriver, "get_date", new=mock.AsyncMock(return_value="2026-10-28")), \
             mock.patch.object(httpx, "HTTPTransport", side_effect=transport), \
             mock.patch.object(httpx, "AsyncHTTPTransport", side_effect=transport), \
             mock.patch.object(httpx._client, "AsyncHTTPTransport", side_effect=transport):
            Path(self.folder.name, "service-token").write_text("offline-service")
            original_bind = server._bind
            def capture_bind(config, settings, tier, clients):
                original_bind(config, settings, tier, clients)
                self.profiles.append(config.llm_profiles)
            self.profiles = []
            log_capture = io.StringIO()
            log_handler = logging.StreamHandler(log_capture)
            logging.getLogger().addHandler(log_handler)
            job_id = "job-0123456789ab"
            try:
                with mock.patch.object(server, "_bind", side_effect=capture_bind):
                    server._start(job_id, dict(goal="在千问闪购里查三家店的价格，不加购、不下单", max_steps=40, latitude=None,
                                               longitude=None, payment_intent=None, app="千问", tier=tier), "查三家店价格", "owner")
                    await asyncio.wait_for(server._jobs[job_id]["task"], 60)
            finally:
                logging.getLogger().removeHandler(log_handler)
                log_handler.close()
            self.logs = log_capture.getvalue()
        return json.loads(Path(self.folder.name, f"{job_id}.done.json").read_text())

    async def test_balance_refusal_names_the_tier_service_and_status_and_is_not_retryable(self):
        record = await self.run_job(402)
        # Mobilerun treats the 402 as permanent: exactly one request reached the configured thorough service.
        self.assertEqual(self.requests, [("provider-0.invalid", "arbitrary-0")])
        self.assertFalse(record["success"])
        self.assertEqual(record["terminal_reason"], "failed")
        self.assertEqual(record["error_code"], "PHONE_MODEL_REFUSED")
        self.assertIs(record["retryable"], False)
        [fact] = record["observed_content"]
        self.assertEqual(fact["provenance"], "observed")
        self.assertIn("thorough", fact["text"])
        self.assertIn("provider-0.invalid", fact["text"])
        self.assertIn("HTTP 402", fact["text"])
        self.assertTrue(record["answer"].startswith("【执行手机模型服务拒绝调用】"), record["answer"])
        self.assertNotIn(WIRE_KEY, record["answer"])
        self.assertNotIn("insufficient", record["answer"])  # provider error text is discarded at the transport boundary
        self.assertNotIn(WIRE_KEY, json.dumps(record))
        self.assertNotIn(WIRE_KEY, self.logs)
        self.assertTrue(self.profiles)
        self.assertNotIn(WIRE_KEY, repr(self.profiles))
        self.assertTrue(self.wire_requests)
        self.assertTrue(all("authorization" not in request.headers for request in self.wire_requests))

    async def test_key_refusal_on_the_fast_tier_is_classified_the_same_way(self):
        record = await self.run_job(401, tier="fast")
        self.assertEqual({host for host, _ in self.requests}, {"provider-0.invalid"})
        self.assertEqual(record["error_code"], "PHONE_MODEL_REFUSED")
        self.assertIs(record["retryable"], False)
        self.assertIn("fast", record["observed_content"][0]["text"])
        self.assertIn("HTTP 401", record["observed_content"][0]["text"])

    async def test_other_model_failures_keep_the_generic_retryable_failure(self):
        record = await self.run_job(400)
        self.assertFalse(record["success"])
        self.assertNotIn("error_code", record)
        self.assertNotIn("observed_content", record)
        self.assertIs(record["retryable"], True)


if __name__ == "__main__":
    unittest.main()
