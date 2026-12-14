#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
VolumeForge local bridge
========================
把 Core Audio 内核包装成本地 HTTP 服务：
    GET  /             -> 静态界面
    GET  /api/state    -> 完整状态快照
    GET  /api/peaks    -> 峰值（供电平动画高频轮询）
    POST /api/cmd      -> 通用指令，body 为 {"cmd": ...}
    POST /api/eq/apply -> 写入 Equalizer APO 配置

端口从 47821 起自增，启动后在 stdout 打印 "VF_PORT=<port>"，
Electron 主进程读取该行来决定加载地址。
"""

import json
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "audio"))

import audio_core  # noqa: E402

UI_DIR = os.path.join(HERE, "ui")
STATE_TTL = 0.35

_cache = {"state": None, "t": 0.0}
_cache_lock = threading.Lock()
_audio = None


def audio():
    global _audio
    if _audio is None:
        _audio = audio_core.Audio()
    return _audio


MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".json": "application/json; charset=utf-8",
    ".ico": "image/x-icon",
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "VolumeForge/1.0"

    def log_message(self, fmt, *args):  # 静默
        pass

    # -- 工具 ---------------------------------------------------------
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _read_json(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0:
                return {}
            raw = self.rfile.read(n)
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    # -- 路由 ---------------------------------------------------------
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/state":
            return self._json(self._state())
        if path == "/api/peaks":
            try:
                pk = audio().peaks()
                sess = pk.get("sessions") or {}
                if pk.get("master", 0) <= 0.0001 and sess:
                    pk["master"] = max(sess.values())
                return self._json(pk)
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 500)
        if path == "/api/health":
            return self._json({"ok": True, "pid": os.getpid()})
        return self._static(path)

    def do_POST(self):
        path = self.path.split("?")[0]
        req = self._read_json()
        if path == "/api/cmd":
            try:
                resp = audio_core.handle(audio(), req)
            except Exception as exc:
                resp = {"ok": False, "error": str(exc)}
            return self._json(resp)
        if path == "/api/quit":
            self._json({"ok": True})
            threading.Timer(0.15, lambda: os._exit(0)).start()
            return
        return self._json({"ok": False, "error": "not found"}, 404)

    # -- 数据 ---------------------------------------------------------
    def _state(self):
        now = time.time()
        with _cache_lock:
            if _cache["state"] is not None and now - _cache["t"] < STATE_TTL:
                return _cache["state"]
        st = audio().snapshot(with_icons=True, with_peaks=True)
        # 端点峰值在某些设备上恒为 0，用会话最大值兜底
        if st.get("master", {}).get("peak", 0) <= 0.0001 and st.get("sessions"):
            st["master"]["peak"] = max(s.get("peak", 0) for s in st["sessions"])
        if st.get("devices"):
            dpk = max((d.get("peak", 0) for d in st["devices"] if d.get("isDefault")), default=0)
            if dpk <= 0.0001:
                for d in st["devices"]:
                    if d.get("isDefault"):
                        d["peak"] = st["master"]["peak"]
        with _cache_lock:
            _cache["state"] = st
            _cache["t"] = time.time()
        return st

    def _static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        rel = os.path.normpath(path.lstrip("/")).replace("\\", "/")
        if rel.startswith("..") or rel.startswith("/"):
            return self._send(403, "forbidden", "text/plain")
        full = os.path.join(UI_DIR, rel)
        if not os.path.isfile(full):
            return self._send(404, "not found", "text/plain")
        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as fh:
            data = fh.read()
        self._send(200, data, MIME.get(ext, "application/octet-stream"))


def pick_port(start=47821, tries=40):
    for p in range(start, start + tries):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", p))
            s.close()
            return p
        except OSError:
            s.close()
            continue
    raise SystemExit("no free port")


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    port = pick_port()
    # 预热：首次创建 Audio 会做 COM 初始化
    try:
        audio()
    except Exception as exc:
        print("VF_ERROR=%s" % exc, flush=True)
    srv = HTTPServer(("127.0.0.1", port), Handler)
    print("VF_PORT=%d" % port, flush=True)
    try:
        srv.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
