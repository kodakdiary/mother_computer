"""Loopback HTTP proxy for the team6 reservation smoke test on the current Wi-Fi path."""
import http.client
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ALB = "tp-team6-1136688930.ap-northeast-1.elb.amazonaws.com"
GET_ROUTES = {"/api/health", "/api/hotels", "/api/availability"}
POST_ROUTES = {"/api/reservations", "/api/reservations/lookup", "/api/reservations/cancel"}
RECEIVE_BUFFER = 1200


class Team6Connection(http.client.HTTPConnection):
    def connect(self):
        last_error = None
        for _, _, _, _, address in socket.getaddrinfo(ALB, 80, socket.AF_INET, socket.SOCK_STREAM):
            upstream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            upstream.settimeout(self.timeout)
            upstream.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, RECEIVE_BUFFER)
            try:
                upstream.connect(address)
            except OSError as error:
                upstream.close()
                last_error = error
            else:
                self.sock = upstream
                return
        raise OSError("Unable to connect to the team6 ALB") from last_error


class Team6Proxy(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def forward(self, allowed_routes):
        destination = urlsplit(self.path)
        if destination.scheme != "http" or destination.netloc != ALB or destination.path not in allowed_routes:
            self.send_error(403)
            return

        request_body = None
        headers = {"Connection": "close"}
        if self.command == "POST":
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 8192:
                self.send_error(400)
                return
            request_body = self.rfile.read(length)
            headers["Content-Type"] = "application/json"
            if self.headers.get("Idempotency-Key"):
                headers["Idempotency-Key"] = self.headers["Idempotency-Key"]

        path = destination.path + ("?" + destination.query if destination.query else "")
        connection = Team6Connection(ALB, timeout=9)
        try:
            connection.request(self.command, path, body=request_body, headers=headers)
            response = connection.getresponse()
            response_body = response.read()
        except (OSError, http.client.HTTPException) as error:
            print(f"Upstream {self.command} {destination.path}: {type(error).__name__}", file=sys.stderr)
            self.send_error(502)
            return
        finally:
            connection.close()

        self.send_response(response.status)
        self.send_header("Content-Type", response.getheader("Content-Type", "application/json"))
        self.send_header("Content-Length", str(len(response_body)))
        self.end_headers()
        self.wfile.write(response_body)

    def do_GET(self):
        self.forward(GET_ROUTES)

    def do_POST(self):
        self.forward(POST_ROUTES)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Team6Proxy) as server:
        Path(sys.argv[1]).write_text(str(server.server_port), encoding="ascii")
        print(f"Listening on 127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()
