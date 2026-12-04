#!/usr/bin/env python3
"""net-test 探针容器内置的极简 HTTP 健康检查服务。

监听 0.0.0.0:PORT（默认 50000），/health、/healthz 或根路径返回 JSON，
其余路径返回 404。供容器内 / 同网段 / host 模式的连通性探测使用。
"""
import json
import os
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "50000"))


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip("/") in ("", "/health", "/healthz"):
            self._send(200, {
                "status": "ok",
                "service": "net-test",
                "container": socket.gethostname(),
            })
        else:
            self._send(404, {"status": "not_found", "path": self.path})

    def do_HEAD(self):
        if self.path.rstrip("/") in ("", "/health", "/healthz"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.end_headers()
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"net-test health server listening on 0.0.0.0:{PORT}", flush=True)
    server.serve_forever()
