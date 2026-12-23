"""Shared fixtures. Unless you ask for the manual tests, no test can open an audio device."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


def pytest_configure(config):
    if config.getoption("markexpr") != "manual":
        def no_audio(*args, **kwargs):
            raise AssertionError("this test tried to use an audio device")

        sys.modules["sounddevice"] = SimpleNamespace(rec=no_audio, play=no_audio, InputStream=no_audio, wait=lambda: None, stop=lambda: None)


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    """Keep tests away from a backend that may be running on this machine."""
    import main
    monkeypatch.setattr(main, "send_voice_state", lambda state: None)
    monkeypatch.setattr(main, "BACKEND_URL", "http://127.0.0.1:0")  # always refuses, at once
    monkeypatch.setattr(main, "VOICE_CHAT_ID", None)


@pytest.fixture
def backend(monkeypatch):
    """A small stand-in for the backend: records requests, answers with replies["METHOD /path"]."""
    import main

    class Backend(BaseHTTPRequestHandler):
        requests, replies = [], {}

        def handle_request(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            key = f"{self.command} {self.path}"
            self.requests.append((key, json.loads(body) if body else None))
            self.send_response(200 if key in self.replies else 404)
            self.end_headers()
            self.wfile.write(json.dumps(self.replies.get(key)).encode())

        do_GET = do_POST = handle_request

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Backend)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setattr(main, "BACKEND_URL", f"http://127.0.0.1:{server.server_port}")
    yield Backend
    server.shutdown()
    server.server_close()
