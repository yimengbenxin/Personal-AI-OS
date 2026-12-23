"""AMap remote MCP URL, secret-file and read/owner_data split contract."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import importlib
from importlib.metadata import version
httpx = importlib.import_module('httpx2' if int(version('mcp').split('.')[0]) >= 2 else 'httpx')
import jsonschema

from capability.packages.amap.server import server
from capability.packages.amap.fake import server as fake

ROOT = Path(__file__).resolve().parents[4]
PACKAGE = Path(__file__).resolve().parents[1]


class Host:
    def __init__(self):
        self.entries = {}

    def add(self, name, function, schema, description):
        self.entries[name] = (function, schema)


class Contract(unittest.TestCase):
    def test_manifest_declares_read_and_owner_data_without_payment(self):
        manifest = json.loads((PACKAGE / "plugin.json").read_text())
        ext = manifest["extensions"]["ai.yimi.capability"]
        for schema, body in (("upstream/plugin-1.0.0.schema.json", manifest),
                             ("manifest.v1.schema.json", ext)):
            jsonschema.validate(body, json.loads((ROOT / "capability/contracts" / schema).read_text()))
        self.assertEqual(ext["tools"]["amap_query"]["effect"], "observe")
        self.assertEqual(ext["tools"]["amap_personal_map"]["effect"], "owner_data")
        self.assertEqual(ext["network"]["egress"], ["mcp.amap.com"])
        self.assertEqual(ext["secrets"], [{"name": "AMAP_WEB_SERVICE_KEY"}])
        host = Host()
        server.register(host)
        self.assertEqual(set(host.entries), set(ext["tools"]))
        self.assertNotIn("personal_map", host.entries["amap_query"][1]["properties"]["operation"]["enum"])

    def test_missing_key_and_disallowed_calls_fail_before_any_official_request(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(server, "remote") as remote:
            self.assertEqual(server.amap_query("maps_weather", {"city": "杭州"})["status"]["reason_code"],
                             "AMAP_KEY_UNAVAILABLE")
            self.assertEqual(server.amap_query("personal_map", {})["status"]["reason_code"],
                             "AMAP_OPERATION_NOT_ALLOWED")
            self.assertEqual(server.amap_query("purchase", {})["status"]["reason_code"],
                             "AMAP_OPERATION_NOT_ALLOWED")
            remote.assert_not_called()
        self.assertEqual(fake.query("purchase", {})["status"]["reason_code"], "AMAP_OPERATION_NOT_ALLOWED")
        with tempfile.TemporaryDirectory() as folder:
            keyfile = Path(folder) / "amap.key"
            keyfile.write_text("synthetic")
            with mock.patch.dict(os.environ, {"AMAP_WEB_SERVICE_KEY": str(keyfile)}), \
                 mock.patch.object(Path, "read_text", side_effect=PermissionError("permission denied")):
                unreadable = server.amap_query("maps_weather", {"city": "杭州"})
        self.assertEqual(unreadable["status"]["reason_code"], "AMAP_KEY_UNAVAILABLE")

    def test_official_http_mcp_handshake_and_map_handoff_preserve_provenance(self):
        calls = []
        def respond(request):
            if request.method in ("GET", "DELETE"):
                return httpx.Response(405 if request.method == "GET" else 204)
            message = json.loads(request.content)
            if message["method"] == "notifications/initialized":
                return httpx.Response(202)
            calls.append((str(request.url), message))
            if message["method"] == "initialize":
                data = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                        "serverInfo": {"name": "amap-official-fixture", "version": "2"}}
            elif message["method"] == "tools/list":
                data = {"tools": [{"name": "maps_weather", "inputSchema": {"type": "object"}},
                                  {"name": "personal_map", "inputSchema": {"type": "object"}}]}
            else:
                data = {"content": [{"type": "text", "text": '{"weather":"晴"}'}],
                        "structuredContent": {"result": "https://surl.amap.com/test-link"}}
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": message["id"], "result": data})
        original_client = httpx.AsyncClient
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "amap.key"
            path.write_text("synthetic-amap-key")
            with mock.patch.dict(os.environ, {"AMAP_WEB_SERVICE_KEY": str(path)}), \
                 mock.patch.object(httpx, "AsyncClient", side_effect=lambda **kwargs:
                            original_client(transport=httpx.MockTransport(respond), **kwargs)):
                result = server.amap_query("maps_weather", {"city": "杭州"})
                generated = server.amap_personal_map({"name": "测试行程"})
        self.assertEqual(result["status"]["state"], "succeeded")
        self.assertEqual(generated["status"]["state"], "succeeded")
        self.assertEqual(result["effects"], [])
        self.assertIn("https://surl.amap.com/test-link", generated["content"][0]["text"])
        self.assertNotIn("synthetic-amap-key", json.dumps((result, generated)))
        invoked = [{key: message["params"][key] for key in ("name", "arguments")}
                   for _, message in calls if message["method"] == "tools/call"]
        self.assertEqual(invoked, [{"name": "maps_weather", "arguments": {"city": "杭州"}},
                                   {"name": "personal_map", "arguments": {"name": "测试行程"}}])
        self.assertTrue(all(url.startswith("https://mcp.amap.com/mcp?key=synthetic-amap-key") for url, _ in calls))
        receipt_schema = json.loads((ROOT / "capability/contracts/receipt.v1.schema.json").read_text())
        jsonschema.validate(result, receipt_schema)
        jsonschema.validate(generated, receipt_schema)

    def test_server_failure_and_non_advertised_tool_are_not_claimed_success(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "key"
            path.write_text("synthetic")
            with mock.patch.dict(os.environ, {"AMAP_WEB_SERVICE_KEY": str(path)}):
                with mock.patch.object(server, "remote", side_effect=ConnectionError("secret:synthetic")):
                    result = server.amap_query("maps_text_search", {"keywords": "景点"})
                self.assertEqual(result["status"]["state"], "failed")
                self.assertNotIn("synthetic", json.dumps(result))
                with mock.patch.object(server, "remote", return_value=None):
                    unavailable = server.amap_query("maps_taxi", {"origin": "one", "destination": "two"})
                self.assertEqual(unavailable["status"]["reason_code"], "AMAP_TOOL_UNAVAILABLE")
                with mock.patch.object(server, "remote", return_value={"status": "0", "info": "bad key"}):
                    rejected = server.amap_query("maps_weather", {"city": "杭州"})
                self.assertEqual(rejected["status"]["reason_code"], "AMAP_OFFICIAL_SERVICE_FAILED")
                with mock.patch.object(server, "remote", return_value={"status": "0", "info": "INVALID_USER_KEY"}):
                    structured_auth = server.amap_query("maps_weather", {"city": "杭州"})
                self.assertEqual(structured_auth["status"], {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"})
                self.assertEqual(structured_auth["next"]["waiting_on"], "owner")
                from capability.sdk.python.streamable_http import McpToolResultError
                auth_err = McpToolResultError({"isError": True, "content": [{"type": "text", "text": "INVALID_USER_KEY synthetic"}]})
                with mock.patch.object(server, "remote", side_effect=auth_err):
                    waiting = server.amap_query("maps_weather", {"city": "杭州"})
                self.assertEqual(waiting["status"], {"state": "waiting", "reason_code": "CREDENTIAL_EXPIRED"})
                self.assertEqual(waiting["next"]["waiting_on"], "owner")
                self.assertNotIn("synthetic", json.dumps(waiting))


if __name__ == "__main__":
    unittest.main()
