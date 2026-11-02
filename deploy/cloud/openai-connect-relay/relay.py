#!/usr/bin/env python3
"""One-source HTTPS CONNECT tunnel. Upstream TLS remains client-to-OpenAI."""
import concurrent.futures
import os
from pathlib import Path
import selectors
import socket
import socketserver
import ssl
import threading

SOURCE = os.environ["RELAY_SOURCE_IPV4"]
TARGET = "api.openai.com:443"


class Tunnel(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            self.request.settimeout(15)
            with self.server.tls.wrap_socket(self.request, server_side=True) as client:
                header = bytearray()
                while not header.endswith(b"\r\n\r\n"):
                    part = client.recv(1)
                    if not part:
                        return
                    header.extend(part)
                    if len(header) > 8192:
                        client.sendall(b"HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n")
                        return
                if bytes(header).split(b"\r\n", 1)[0] not in (
                    b"CONNECT api.openai.com:443 HTTP/1.1",
                    b"CONNECT api.openai.com:443 HTTP/1.0",
                ):
                    client.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                    return
                try:
                    upstream = socket.create_connection(("api.openai.com", 443), timeout=15)
                except OSError:
                    client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                    return
                with upstream, selectors.DefaultSelector() as poll:
                    client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    client.settimeout(60)
                    upstream.settimeout(60)
                    poll.register(client, selectors.EVENT_READ, upstream)
                    poll.register(upstream, selectors.EVENT_READ, client)
                    while True:
                        events = ([(poll.get_key(client), selectors.EVENT_READ)]
                                  if client.pending() else poll.select(timeout=120))
                        if not events:
                            return
                        for event, _ in events:
                            data = event.fileobj.recv(65536)
                            if not data:
                                return
                            event.data.sendall(data)
        except (OSError, ssl.SSLError) as error:
            print(f"tunnel_closed={type(error).__name__}", flush=True)


class Relay(socketserver.TCPServer):
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, address, tls):
        self.tls = tls
        self.slots = threading.BoundedSemaphore(64)
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=64)
        super().__init__(address, Tunnel)

    def verify_request(self, request, address):
        return address[0] == SOURCE and self.slots.acquire(blocking=False)

    def process_request(self, request, address):
        self.pool.submit(self.run_tunnel, request, address)

    def run_tunnel(self, request, address):
        try:
            self.finish_request(request, address)
        finally:
            self.shutdown_request(request)
            self.slots.release()


if __name__ == "__main__":
    credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(credentials / "certificate", credentials / "private-key")
    with Relay(("0.0.0.0", 18443), tls) as relay:
        print(f"listening=18443 source={SOURCE} target={TARGET}", flush=True)
        relay.serve_forever()
