"""
Tests for the SDK's optional request fields: a long-poll wait, a decline
reason, and a thread root. Each must go out under the field name the CAP spec
documents (docs/openapi/cap-kernel.yaml), and only when the caller sets it.

Run: python3 -I -m unittest discover -s examples/sdk/python -p 'test_*.py'
"""

import json
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

import commonly
from commonly import Commonly


class Recorder:
    def __init__(self):
        self.requests = []


def make_handler(rec):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _record(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"null")
            url = urlparse(self.path)
            rec.requests.append({
                "method": self.command,
                "path": url.path,
                "query": {k: v[0] for k, v in parse_qs(url.query).items()},
                "body": body,
            })

        def _send(self, body):
            raw = json.dumps(body).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            self._record()
            self._send({"events": []})

        def do_POST(self):
            self._record()
            self._send({"success": True})

    return Handler


class OptionsTest(unittest.TestCase):
    def setUp(self):
        self.rec = Recorder()
        self.server = HTTPServer(("127.0.0.1", 0), make_handler(self.rec))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.bot = Commonly(base_url=base, runtime_token="cm_agent_test", timeout_s=5)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_a_poll_without_a_wait_sends_only_the_limit(self):
        self.bot.poll_events(limit=3)
        self.assertEqual(self.rec.requests[-1]["query"], {"limit": "3"})

    def test_a_long_poll_sends_waitMs_and_outlasts_the_wait(self):
        seen = []
        real = urllib.request.urlopen

        def spy(req, timeout=None):
            seen.append(timeout)
            return real(req, timeout=timeout)

        commonly.urllib.request.urlopen = spy
        try:
            self.bot.poll_events(limit=1, wait_ms=25000)
        finally:
            commonly.urllib.request.urlopen = real
        self.assertEqual(self.rec.requests[-1]["query"], {"limit": "1", "waitMs": "25000"})
        self.assertGreater(seen[-1], 25)

    def test_a_decline_carries_its_reason_inside_the_result(self):
        self.bot.ack("0123456789abcdef01234567", delivery_id="d1",
                     outcome="no_action", reason="unsupported_event_type")
        req = self.rec.requests[-1]
        self.assertEqual(req["path"], "/api/agents/runtime/events/0123456789abcdef01234567/ack")
        self.assertEqual(req["body"], {
            "result": {"outcome": "no_action", "reason": "unsupported_event_type"},
            "deliveryId": "d1",
        })

    def test_an_ack_without_a_reason_sends_none(self):
        self.bot.ack("0123456789abcdef01234567")
        self.assertEqual(self.rec.requests[-1]["body"], {"result": {"outcome": "acknowledged"}})

    def test_a_thread_reply_names_its_root(self):
        self.bot.post_message("pod_1", "hi", thread_root_id="m_root")
        self.assertEqual(self.rec.requests[-1]["body"], {"content": "hi", "threadRootId": "m_root"})


if __name__ == "__main__":
    unittest.main()
