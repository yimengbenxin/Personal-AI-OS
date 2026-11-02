"""Authority handles drive the pinned Mobilerun/OpenAILike streaming SDK, offline."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import httpx
from llama_index.core.base.llms.types import ChatMessage
from mobilerun.agent.utils.inference import acall_with_retries
from mobilerun.agent.utils.llm_picker import load_llms_from_profiles
from mobilerun.config_manager import ConfigLoader

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server
from model_settings_fixture import snapshot

CONFIG = Path(__file__).with_name("mobilerun-config.example.yaml")


def offline_http(tmp, endpoint):
    token = Path(tmp, "service-token")
    token.write_text("synthetic-service-token")

    def transport(*_args, **_kwargs):
        return httpx.MockTransport(endpoint)

    stack = ExitStack()
    stack.enter_context(mock.patch.dict(os.environ, {
        "PAIOS_MODEL_SETTINGS_SERVICE_URL": "http://settings.invalid",
        "PAIOS_MODEL_SETTINGS_TOKEN_FILE": str(token),
    }))
    stack.enter_context(mock.patch("httpx._client.AsyncHTTPTransport", side_effect=transport))
    stack.enter_context(mock.patch("httpx.AsyncHTTPTransport", side_effect=transport))
    stack.enter_context(mock.patch("httpx.HTTPTransport", side_effect=transport))
    return stack


def stream_response(request):
    body = json.loads(request.content)
    events = []
    for delta, finish in (({"role": "assistant", "content": "Read."}, None), ({}, "stop")):
        chunk = {"id": "offline", "object": "chat.completion.chunk", "created": 0,
                 "model": body["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
        events.append("data: " + json.dumps(chunk) + "\n\n")
    return httpx.Response(200, headers={"content-type": "text/event-stream"},
                          text="".join(events) + "data: [DONE]\n\n")


class ThoroughBudget(unittest.IsolatedAsyncioTestCase):
    async def test_authority_snapshot_and_five_role_sdk_calls_keep_parameters_and_task_session(self):
        requests, wire_requests, service_reads, credential_reads = [], [], [], []
        current = None
        keys = {}

        def endpoint(request):
            if request.url.host == "settings.invalid":
                body = json.loads(request.content)
                self.assertEqual(request.headers["authorization"], "Bearer synthetic-service-token")
                service_reads.append((request.url.path, body))
                if request.url.path.endswith("/executor"):
                    return httpx.Response(200, json=current)
                credential_reads.append(body)
                key = keys.get(body.get("handle"))
                return httpx.Response(200, json={"key": key}) if key else httpx.Response(403, json={"error": "denied"})

            body = json.loads(request.content)
            requests.append((request.url.host, request.url.path, dict(request.headers), body))
            wire_requests.append(request)
            return stream_response(request)

        with tempfile.TemporaryDirectory() as tmp:
            transport = offline_http(tmp, endpoint)
            with transport:
                for run, tier in enumerate(("thorough", "fast")):
                    current = snapshot(tier, suffix=str(run))
                    handle = current["roles"]["manager"]["credential_handle"]
                    keys[handle] = f"synthetic-wire-key-{run}"
                    settings = await server._resolve_models(tier)
                    config = ConfigLoader.load(str(CONFIG))
                    async with server._model_transports(settings, server._ipv4_clients, server._join_cleanup) as model_clients:
                        clients, refused = model_clients
                        server._bind(config, settings, tier, clients)
                        if tier == "thorough":
                            server._thorough(config)
                            self.assertTrue(config.agent.fast_agent.vision)
                            self.assertTrue(config.agent.use_normalized_coordinates)
                        llms = load_llms_from_profiles(config.llm_profiles)
                        safe_config = json.dumps(settings) + repr(config.llm_profiles)
                        for role, llm in llms.items():
                            self.assertEqual(llm.metadata.is_function_calling_model, tier == "fast")
                            self.assertEqual(llm.metadata.context_window, 123456)
                            self.assertEqual(str(llm.api_key), "authority-transport")
                            self.assertNotIn(keys[handle], safe_config)
                            await acall_with_retries(llm, [ChatMessage(role="user", content="Read.")], stream=True)
                        self.assertEqual(refused, [])

        self.assertEqual([path for path, _ in service_reads].count("/internal/model-settings/executor"), 2)
        self.assertEqual(len(credential_reads), 2)  # one frozen lookup for the shared handle in each task
        self.assertEqual([value["handle"] for value in credential_reads], ["handle-0", "handle-1"])
        self.assertEqual(len(requests), 10)
        for run in range(2):
            group = requests[run * 5:(run + 1) * 5]
            for host, path, headers, body in group:
                self.assertEqual(host, f"provider-{run}.invalid")
                self.assertEqual(path, "/v1/chat/completions")
                self.assertEqual(headers["authorization"], f"Bearer synthetic-wire-key-{run}")
                self.assertTrue(body["stream"])
                self.assertEqual(body["max_tokens"], 512)
                self.assertEqual(body["top_p"], 0.8)
                self.assertEqual(body["thinking_budget"], 1024)
                self.assertEqual(body["thinking"], {"type": "enabled" if run == 0 else "disabled"})
                self.assertEqual(body["model"], f"arbitrary-{run}")
            self.assertEqual(len({row[2]["x-provider-session"] for row in group}), 1)
        self.assertNotEqual(requests[0][2]["x-provider-session"], requests[5][2]["x-provider-session"])
        self.assertTrue(wire_requests)
        self.assertTrue(all("authorization" not in request.headers for request in wire_requests))

    async def test_same_proxy_uses_distinct_handles_and_same_handle_uses_distinct_origins(self):
        current = snapshot("thorough", suffix="1")
        handle_a, handle_b = "handle-a", "handle-b"
        host_by_role = {
            "fast_agent": ("provider-a.invalid", handle_a),
            "app_opener": ("provider-a.invalid", handle_b),
            "structured_output": ("provider-b.invalid", handle_a),
            "manager": ("provider-b.invalid", handle_b),
            "executor": ("provider-c.invalid", handle_b),
        }
        for role, (host, handle) in host_by_role.items():
            route = current["roles"][role]
            route["credential_handle"] = handle
            route["model_id"] = role
            route["provider"]["base_url"] = f"https://{host}/v1"
            route["provider"]["egress_proxy"] = "http://proxy.invalid:8080"

        keys = {handle_a: "synthetic-key-a", handle_b: "synthetic-key-b"}
        credential_reads, requests, wire_requests = [], [], []

        def endpoint(request):
            if request.url.host == "settings.invalid":
                body = json.loads(request.content)
                credential_reads.append(body)
                return httpx.Response(200, json={"key": keys[body["handle"]]})
            if request.url.path.endswith("/redirect"):
                requests.append((request.url.host, "redirect", request.headers["authorization"],
                                 request.headers.get("x-provider-session")))
                wire_requests.append(request)
                return httpx.Response(302, headers={"location": "https://redirect.invalid/v1/capture"}, request=request)
            body = json.loads(request.content)
            requests.append((request.url.host, body["model"], request.headers["authorization"],
                             request.headers["x-provider-session"]))
            wire_requests.append(request)
            return stream_response(request)

        with tempfile.TemporaryDirectory() as tmp:
            with offline_http(tmp, endpoint):
                config = ConfigLoader.load(str(CONFIG))
                async with server._model_transports(current, server._ipv4_clients, server._join_cleanup) as model_clients:
                    clients, _ = model_clients
                    server._bind(config, current, "thorough", clients)
                    llms = load_llms_from_profiles(config.llm_profiles)
                    # Rotation after task preflight must not change this task's in-flight credential objects.
                    keys[handle_a], keys[handle_b] = "rotated-key-a", "rotated-key-b"
                    for role in host_by_role:
                        await acall_with_retries(llms[role], [ChatMessage(role="user", content="Read.")], stream=True)
                    redirect_client = clients(current["roles"]["manager"])["async_http_client"]
                    redirected = await redirect_client.get("https://provider-b.invalid/v1/redirect")
                    self.assertEqual(redirected.status_code, 302)
                    self.assertNotIn("authorization", redirected.request.headers)

        self.assertEqual({body["handle"] for body in credential_reads}, {handle_a, handle_b})
        self.assertEqual(len(credential_reads), 2)
        self.assertEqual(len(requests), 6)
        for host, role, authorization, _session in requests[:5]:
            self.assertEqual(host, host_by_role[role][0])
            expected = "synthetic-key-a" if host_by_role[role][1] == handle_a else "synthetic-key-b"
            self.assertEqual(authorization, f"Bearer {expected}")
        self.assertEqual(requests[5][0:2], ("provider-b.invalid", "redirect"))
        self.assertEqual(requests[5][2], "Bearer synthetic-key-b")
        self.assertNotIn("redirect.invalid", [request.url.host for request in wire_requests])
        self.assertEqual(len({session for _, _, _, session in requests[:5]}), 1)
        self.assertTrue(all("authorization" not in request.headers for request in wire_requests))

    async def test_credential_preflight_failure_happens_before_device_lease(self):
        settings = snapshot("fast")
        settings_reads, lease = [], mock.AsyncMock()

        def endpoint(request):
            if request.url.path.endswith("/executor"):
                return httpx.Response(200, json=settings)
            settings_reads.append(json.loads(request.content))
            return httpx.Response(503, json={"error": "synthetic-private-detail"})

        with tempfile.TemporaryDirectory() as tmp:
            with offline_http(tmp, endpoint):
                with mock.patch.object(server, "_errand", lease):
                    result = await server._errand_task("Read", 5, None, None, None, None, "fast")
        lease.assert_not_awaited()
        self.assertEqual(len(settings_reads), 1)
        self.assertFalse(result["success"])
        self.assertIn("HTTP 503", result["answer"])
        self.assertNotIn("synthetic-private-detail", result["answer"])


if __name__ == "__main__":
    unittest.main()
