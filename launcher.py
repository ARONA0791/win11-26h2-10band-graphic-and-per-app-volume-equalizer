#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
VolumeForge 独立启动器（无需 Electron）
=======================================
在没有 Electron 运行时的机器上，用系统自带的 Edge / Chrome 的 --app 模式
承载界面，窗口无地址栏、外观接近原生应用。

    python launcher.py            正常启动
    python launcher.py --browser  强制使用浏览器外壳
"""

import os
import socket
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "src", "server.py")
PROFILE = os.path.join(os.environ.get("TEMP", HERE), "VolumeForge-profile")

BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


def find_browser():
    for p in BROWSERS:
        if os.path.exists(p):
            return p
    return None


def wait_port(timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        for port in range(47821, 47861):
            s = socket.socket()
            s.settimeout(0.12)
            try:
                s.connect(("127.0.0.1", port))
                s.close()
                return port
            except OSError:
                s.close()
        time.sleep(0.15)
    return None


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    creationflags = 0
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    server = subprocess.Popen([sys.executable, SERVER], cwd=HERE,
                              creationflags=creationflags,
                              stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL)

    port = wait_port()
    if not port:
        print("音频服务未能启动。")
        try:
            server.terminate()
        except Exception:
            pass
        return 1

    url = "http://127.0.0.1:%d/" % port
    browser = find_browser()
    if not browser or "--browser" in sys.argv:
        browser = find_browser()

    try:
        if browser:
            proc = subprocess.Popen([
                browser,
                "--app=" + url,
                "--window-size=1160,792",
                "--user-data-dir=" + PROFILE,
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-features=Translate,MediaRouter",
            ])
            proc.wait()
        else:
            import webbrowser
            webbrowser.open(url)
            print("已在默认浏览器中打开：%s" % url)
            print("关闭本窗口即停止服务。按 Ctrl+C 退出。")
            while True:
                time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            server.terminate()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
