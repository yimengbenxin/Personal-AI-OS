"""Loopback-only tests for the OpenAI CONNECT relay."""
import importlib.util
import os
from pathlib import Path
import socket
import socketserver
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent
os.environ["RELAY_SOURCE_IPV4"] = "127.0.0.1"
spec = importlib.util.spec_from_file_location("openai_connect_relay", ROOT / "relay.py")
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class FakeOpenAIHandler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            with self.server.tls.wrap_socket(self.request, server_side=True) as connection:
                request = bytearray()
                while not request.endswith(b"\r\n\r\n"):
                    part = connection.recv(4096)
                    if not part:
                        break
                    request.extend(part)
                self.server.request_bytes = bytes(request)
                connection.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
        except Exception as error:  # Surface worker errors to the owning test.
            self.server.error = error
        finally:
            self.server.finished.set()


class FakeOpenAIServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address, tls):
        self.tls = tls
        self.request_bytes = b""
        self.error = None
        self.finished = threading.Event()
        super().__init__(address, FakeOpenAIHandler)


class RelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="openai-connect-relay-")
        directory = Path(cls.temporary.name)
        cls.certificate = directory / "certificate.pem"
        cls.private_key = directory / "private-key.pem"
        subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(cls.private_key), "-out", str(cls.certificate),
                "-days", "1", "-subj", "/CN=localhost",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_tls.minimum_version = ssl.TLSVersion.TLSv1_2
        server_tls.load_cert_chain(cls.certificate, cls.private_key)
        cls.relay = relay.Relay(("127.0.0.1", 0), server_tls)
        cls.relay_thread = threading.Thread(target=cls.relay.serve_forever, daemon=True)
        cls.relay_thread.start()
        cls.address = cls.relay.server_address

    @classmethod
    def tearDownClass(cls):
        cls.relay.shutdown()
        cls.relay.server_close()
        cls.relay.pool.shutdown(wait=True)
        cls.relay_thread.join(timeout=3)
        cls.temporary.cleanup()

    def connect_tls(self, source="127.0.0.1"):
        raw = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        raw.settimeout(5)
        raw.bind((source, 0))
        raw.connect(self.address)
        context = ssl._create_unverified_context()
        return context.wrap_socket(raw, server_hostname="localhost")

    @staticmethod
    def read_header(connection):
        response = bytearray()
        while not response.endswith(b"\r\n\r\n"):
            part = connection.recv(1)
            if not part:
                break
            response.extend(part)
            if len(response) > 8192:
                raise AssertionError("relay response header exceeded the bound")
        return bytes(response)

    def connect_tunnel(self, connection, target="api.openai.com:443"):
        connection.sendall(
            f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode("ascii")
        )
        return self.read_header(connection)

    def test_rejected_loopback_source_is_closed_before_tls(self):
        raw = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        raw.settimeout(3)
        try:
            with patch.object(relay, "SOURCE", "127.0.0.2"):
                # Keep both ends on loopback; this process uses 127.0.0.1 as the
                # client source, which the temporary allow-list entry rejects.
                raw.connect(self.address)
                self.assertEqual(raw.recv(1), b"")
        finally:
            raw.close()

    def test_only_literal_openai_connect_target_is_admitted(self):
        connection = self.connect_tls()
        with connection:
            with patch.object(relay.socket, "create_connection", side_effect=AssertionError("unexpected upstream connect")):
                response = self.connect_tunnel(connection, "api.openai.com.evil:443")
        self.assertTrue(response.startswith(b"HTTP/1.1 403 Forbidden"), response)

    def test_tls_in_tls_tunnel_forwards_websocket_upgrade_bytes_unchanged(self):
        upstream_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        upstream_tls.load_cert_chain(self.certificate, self.private_key)
        fake = FakeOpenAIServer(("127.0.0.1", 0), upstream_tls)
        thread = threading.Thread(target=fake.serve_forever, daemon=True)
        thread.start()
        original_connect = socket.create_connection
        try:
            connection = self.connect_tls()
            with connection:
                def connect_local(address, timeout=None, source_address=None):
                    self.assertEqual(address, ("api.openai.com", 443))
                    return original_connect(("127.0.0.1", fake.server_address[1]), timeout, source_address)

                with patch.object(relay.socket, "create_connection", side_effect=connect_local):
                    response = self.connect_tunnel(connection)
                    self.assertTrue(response.startswith(b"HTTP/1.1 200 Connection Established"), response)
                    self.assertEqual(
                        self.inner_tls_exchange(connection),
                        b"HTTP/1.1 101 Switching Protocols\r\n\r\n",
                    )
            self.assertTrue(fake.finished.wait(3), "fake upstream did not finish")
            self.assertIsNone(fake.error)
            self.assertEqual(
                fake.request_bytes,
                b"GET /live/sessions HTTP/1.1\r\nHost: api.openai.com\r\nUpgrade: websocket\r\n\r\n",
            )
        finally:
            fake.shutdown()
            fake.server_close()
            thread.join(timeout=3)

    def inner_tls_exchange(self, outer_tls):
        incoming = ssl.MemoryBIO()
        outgoing = ssl.MemoryBIO()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        inner = context.wrap_bio(incoming, outgoing, server_side=False, server_hostname="api.openai.com")

        def flush():
            payload = outgoing.read()
            if payload:
                outer_tls.sendall(payload)

        while True:
            try:
                inner.do_handshake()
                flush()
                break
            except ssl.SSLWantReadError:
                flush()
                incoming.write(outer_tls.recv(65536))

        request = (
            b"GET /live/sessions HTTP/1.1\r\nHost: api.openai.com\r\n"
            b"Upgrade: websocket\r\n\r\n"
        )
        inner.write(request)
        flush()
        while True:
            try:
                response = inner.read(4096)
                if response:
                    return response
            except ssl.SSLWantReadError:
                flush()
                incoming.write(outer_tls.recv(65536))

    def test_upstream_connection_failure_returns_502(self):
        connection = self.connect_tls()
        with connection:
            with patch.object(relay.socket, "create_connection", side_effect=OSError("offline")):
                response = self.connect_tunnel(connection)
        self.assertTrue(response.startswith(b"HTTP/1.1 502 Bad Gateway"), response)


if __name__ == "__main__":
    unittest.main(verbosity=2)
