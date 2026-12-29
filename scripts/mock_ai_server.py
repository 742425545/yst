# -*- coding: utf-8 -*-
"""
本地 mock OpenAI 兼容端点（E2E 自测 AI 助手用，Python 标准库，无第三方依赖）：
- 监听 127.0.0.1:22999（可用 MOCK_AI_PORT 覆盖）
- POST /v1/chat/completions：校验 Authorization: Bearer 头；返回固定回答（含 bash 代码块）
- GET /health：存活探针
用法：python scripts/mock_ai_server.py
"""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get("MOCK_AI_PORT", "22999"))
REPLY = "端口未监听或防火墙拦截。\n```bash\nss -lntp | grep 80\n```\n执行后重试。"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 静默日志
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"ok": True})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b""
        if self.path != "/v1/chat/completions":
            self._json(404, {"error": "not found"})
            return
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) <= len("Bearer "):
            self._json(401, {"error": {"message": "missing api key"}})
            return
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            self._json(400, {"error": {"message": "bad json"}})
            return
        if not req.get("model") or not req.get("messages"):
            self._json(400, {"error": {"message": "model/messages required"}})
            return
        self._json(200, {"id": "mock-ai", "choices": [{"message": {"role": "assistant", "content": REPLY}}]})


if __name__ == "__main__":
    print("mock ai server listening on 127.0.0.1:%d" % PORT, flush=True)
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
