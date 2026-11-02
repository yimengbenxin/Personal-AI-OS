"""Task-scoped executor credentials are released on cancellation and failed construction."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest import mock

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
import executor_models
import server
from model_settings_fixture import snapshot


class TrackingKey(str):
    def __new__(cls, value, released):
        result = super().__new__(cls, value)
        result.released = released
        return result

    def __del__(self):
        self.released.append("released")


class TrackingSyncTransport(httpx.BaseTransport):
    def __init__(self, closed):
        self.closed = closed

    def handle_request(self, request):
        return httpx.Response(200, request=request, json={"ok": True})

    def close(self):
        self.closed.append("sync")


class TrackingAsyncTransport(httpx.AsyncBaseTransport):
    def __init__(self, closed):
        self.closed = closed

    async def handle_async_request(self, request):
        return httpx.Response(200, request=request, json={"ok": True})

    async def aclose(self):
        self.closed.append("async")


class ExecutorCredentialCleanup(unittest.IsolatedAsyncioTestCase):
    async def test_cancellation_after_client_creation_closes_both_paths_and_scrubs_key(self):
        settings = snapshot("fast")
        released, closed, wires = [], [], []

        async def service(path, payload):
            self.assertEqual(path, "credential")
            self.assertEqual(payload["handle"], "handle-0")
            return {"key": TrackingKey("synthetic-cancel-key", released)}

        def create(refused, wire, stack):
            wires.append(wire)
            return server._ipv4_clients(refused, wire, stack)

        def sync_transport(*_args, **_kwargs):
            return TrackingSyncTransport(closed)

        def async_transport(*_args, **_kwargs):
            return TrackingAsyncTransport(closed)

        entered = asyncio.Event()

        async def run():
            async with executor_models.transports(settings, create, server._join_cleanup) as (clients, _):
                clients(settings["roles"]["manager"])
                entered.set()
                await asyncio.Event().wait()

        with mock.patch.object(executor_models, "_service", new=service), \
             mock.patch.object(httpx, "HTTPTransport", side_effect=sync_transport), \
             mock.patch.object(httpx, "AsyncHTTPTransport", side_effect=async_transport):
            task = asyncio.create_task(run())
            await entered.wait()
            credential_ref = wires[0]._credential
            self.assertEqual(credential_ref, ["synthetic-cancel-key"])
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        self.assertEqual(credential_ref, [])
        self.assertCountEqual(closed, ["sync", "async"])
        self.assertEqual(len(closed), 2)
        self.assertEqual(released, ["released"])

    async def test_partial_handle_preflight_releases_first_key_before_constructing_clients(self):
        settings = snapshot("fast")
        settings["roles"]["executor"]["credential_handle"] = "handle-second"
        released, calls, created, cleaned = [], [], [], []

        async def service(path, payload):
            calls.append((path, payload["handle"]))
            if payload["handle"] == "handle-0":
                return {"key": TrackingKey("synthetic-partial-key", released)}
            raise RuntimeError("synthetic credential preflight failure")

        async def cleanup(work):
            cleaned.append(True)
            await work

        with mock.patch.object(executor_models, "_service", new=service):
            with self.assertRaisesRegex(RuntimeError, "preflight failure"):
                async with executor_models.transports(settings, lambda *_: created.append(True), cleanup):
                    self.fail("all handles must preflight before the task context is yielded")

        self.assertEqual(calls, [("credential", "handle-0"), ("credential", "handle-second")])
        self.assertEqual(created, [])
        self.assertEqual(cleaned, [True])
        self.assertEqual(released, ["released"])

    async def test_partial_sync_async_client_construction_clears_key_and_closes_created_sync_client(self):
        settings = snapshot("fast")
        released, closed, wires = [], [], []

        async def service(path, payload):
            return {"key": TrackingKey("synthetic-construction-key", released)}

        def create(refused, wire, stack):
            wires.append(wire)
            return server._ipv4_clients(refused, wire, stack)

        def sync_transport(*_args, **_kwargs):
            return TrackingSyncTransport(closed)

        def async_transport(*_args, **_kwargs):
            return TrackingAsyncTransport(closed)

        with mock.patch.object(executor_models, "_service", new=service), \
             mock.patch.object(httpx, "HTTPTransport", side_effect=sync_transport), \
             mock.patch.object(httpx, "AsyncHTTPTransport", side_effect=async_transport), \
             mock.patch.object(httpx, "AsyncClient", side_effect=RuntimeError("synthetic async client constructor failure")):
            with self.assertRaisesRegex(RuntimeError, "constructor failure"):
                async with executor_models.transports(settings, create, server._join_cleanup) as (clients, _):
                    clients(settings["roles"]["manager"])

        self.assertEqual(wires[0]._credential, [])
        self.assertCountEqual(closed, ["sync", "async"])
        self.assertEqual(len(closed), 2)
        self.assertEqual(released, ["released"])


if __name__ == "__main__":
    unittest.main()


class CredentialServiceBodyNeverLogged(unittest.IsolatedAsyncioTestCase):
    """N16-DELTA-D-RR3-P1-06 (no change in N16): the internal credential response body never reaches logs or errors."""

    async def test_success_and_failure_responses_stay_out_of_logs_and_messages(self):
        import io
        import json
        import logging
        import os
        import tempfile
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        synthetic = "synthetic-credential-body-0042"
        replies = [(200, json.dumps({"key": synthetic})), (500, '{"key": "' + synthetic + '"'), (200, "not-json " + synthetic)]

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                status, body = replies.pop(0)
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *args):
                pass
        service = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=service.serve_forever, daemon=True).start()
        self.addCleanup(service.shutdown)
        with tempfile.NamedTemporaryFile("w", suffix=".token") as token:
            token.write("synthetic-service-token")
            token.flush()
            stream, root = io.StringIO(), logging.getLogger()
            handler, level = logging.StreamHandler(stream), root.level
            root.addHandler(handler)
            root.setLevel(logging.DEBUG)
            try:
                with mock.patch.dict(os.environ, {"PAIOS_MODEL_SETTINGS_SERVICE_URL": "http://127.0.0.1:%d" % service.server_address[1],
                                                  "PAIOS_MODEL_SETTINGS_TOKEN_FILE": token.name}):
                    payload = {"environment_id": "fixture", "profile": "executor", "revision": 1, "handle": "h"}
                    self.assertEqual((await executor_models._service("credential", payload))["key"], synthetic)
                    for _ in range(2):
                        with self.assertRaises(RuntimeError) as failure:
                            await executor_models._service("credential", payload)
                        self.assertNotIn(synthetic, str(failure.exception))
                        self.assertIsNone(failure.exception.__cause__)
            finally:
                root.removeHandler(handler)
                root.setLevel(level)
        self.assertNotIn(synthetic, stream.getvalue())
