"""Real stdio MCP sessions, with offline transport boundaries and no model calls."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[4]
PACKAGE = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / "capability/contracts/receipt.v1.schema.json").read_text())


class Wire(unittest.IsolatedAsyncioTestCase):
    async def test_resident_restart_preserves_foreign_and_unbound_jobs(self):
        with tempfile.TemporaryDirectory() as folder:
            records = {}
            for jid, backend in (("job-0123456789ab", {"provider": "agentbay", "device": ""}),
                                 ("job-abcdef012345", None)):
                path = Path(folder, jid + ".running.json")
                record = {"job_id": jid, "principal_id": "owner", "state": "running"}
                if backend is not None:
                    record["backend"] = backend
                records[path] = json.dumps(record)
                path.write_text(records[path])
            params = StdioServerParameters(command=sys.executable, args=[str(PACKAGE / "server/main.py")],
                env={**os.environ, "PAIOS_ERRAND_SPOOL": folder, "PAIOS_PHONE_PROVIDER": "mac-resident",
                     "PAIOS_PHONE_LOCK_DIR": folder, "PAIOS_PHONE_SERIAL": "127.0.0.1:5555",
                     "PAIOS_ADB": "/nonexistent/offline-test-adb"})
            jid = "job-111111111111"
            running = Path(folder, jid + ".running.json")
            async with stdio_client(params) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                running.write_text(json.dumps({"job_id": jid, "principal_id": "owner", "state": "running",
                    "task": "send fixture", "app": None, "task_type": "send_message", "started_at": "2026-11-01T00:00:00.000Z",
                    "phone_started_at": "2026-11-01T00:00:01.000Z",
                    "backend": {"provider": "mac-resident", "device": "127.0.0.1:5555"}}))
                duplicate = subprocess.run([sys.executable, str(PACKAGE / "server/main.py")], input=b"",
                                           capture_output=True, timeout=5, env=params.env)
                self.assertNotEqual(duplicate.returncode, 0)
                self.assertIn(b"BlockingIOError", duplicate.stderr)
                self.assertTrue(running.exists())
                self.assertEqual({path: path.read_text() for path in records}, records)
            async with stdio_client(params) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                recovered = json.loads(Path(folder, jid + ".done.json").read_text())
                self.assertEqual((recovered["terminal_reason"], recovered["capability_receipt"]["status"]["state"]),
                                 ("interrupted", "unknown"))
                self.assertFalse(running.exists())
                self.assertEqual({path: path.read_text() for path in records}, records)

    async def test_image_smoke_accepts_manifest_catalog_before_loading_model_resources(self):
        from capability.packages.phone.server import host
        from capability.packages.phone.tests.launch_smoke import smoke

        # Keep the real package loader and stdio host. Stop before credentials,
        # model dependencies, or any device work can be reached.
        with tempfile.TemporaryDirectory() as home, \
             patch.dict(os.environ, {"HOME": home, "HERMES_HOME": home}), \
             patch.object(host.executor, "_load_model", side_effect=RuntimeError("fixture-resource-boundary")):
            with self.assertRaisesRegex(RuntimeError, "^fixture-resource-boundary$"):
                await smoke(sys.executable, ROOT / "deploy/cloud/hermes-init.py")

    async def test_real_offline_and_fake_hosts_return_receipts_for_all_tools(self):
        for mode in ("server/main.py", "fake/server.py"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as folder:
                params = StdioServerParameters(command=sys.executable, args=[str(PACKAGE / mode)],
                    env={**os.environ, "PAIOS_ERRAND_SPOOL": folder, "PAIOS_PHONE_PROVIDER": "",
                         "PAIOS_PHONE_SERIAL": "", "PAIOS_ADB": "/nonexistent/offline-test-adb"})
                async with stdio_client(params) as (read, write):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        catalog = await session.list_tools()
                        self.assertEqual(len(catalog.tools), 9)
                        async def call(name, **args):
                            result = await session.call_tool(name, {"principal_id": "owner", **args})
                            self.assertFalse(result.isError)
                            Draft202012Validator(SCHEMA).validate(result.structuredContent)
                            self.assertEqual(len(result.content), 1)
                            self.assertEqual(result.content[0].type, "text")
                            return result.structuredContent
                        query = await call("phone_status")
                        self.assertNotIn("job", query)
                        self.assertEqual(query["status"]["state"], "succeeded")
                        await call("phone_check", job_id="job-0123456789ab")
                        await call("phone_control_link")
                        await call("phone_start")
                        await call("phone_restore_apps", apps=["千问"])
                        await call("phone_save_apps", apps=["千问"])
                        await call("phone_close")
                        await call("phone_cancel")
                        body = await call("phone_task", goal="离线合同", task_type="read_app",
                                          app="千问" if mode.startswith("fake") else "offline-invalid-app")
                        if mode.startswith("fake"):
                            self.assertEqual(body["status"]["state"], "accepted")
                            for _ in range(50):
                                status = await call("phone_status", job_id=body["job"]["id"])
                                if status["status"]["state"] not in {"running", "accepted"}:
                                    break
                                await asyncio.sleep(.01)
                            self.assertEqual(status["status"]["state"], "succeeded")
                            self.assertEqual(status["effects"][0]["kind"], "observe")
                            self.assertGreater(status["job"]["revision"], body["job"]["revision"])
                        else:
                            self.assertEqual(body["status"]["state"], "failed")
                            self.assertIn("offline-invalid-app", body["content"][0]["text"])


if __name__ == "__main__":
    unittest.main()
