"""
Tests for the SDK's request options and its run loop's acks. Each field must
go out under the name the CAP spec documents (docs/openapi/cap-kernel.yaml),
and only when the caller sets it.

Run: python3 -I -m unittest discover -s examples/sdk/python -p 'test_*.py'
"""

import json
import socket
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

import commonly
from commonly import Commonly, CommonlyError, decline

EVENT = "0123456789abcdef01234567"


class Recorder:
    def __init__(self):
        self.requests = []
        self.events = []          # handed out once, on the next poll
        self.post_answer = {"success": True, "message": {"id": "m9"}}
        self.raw_answer = None    # a non-JSON body for every answer
        self.raw_bytes = None     # raw bytes for every answer
        self.short_body = False   # claim more bytes than are sent, then close
        self.status = None        # an error status for every answer
        self.cut_once = False     # the status and short body apply to one answer only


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
            return url.path

        def _send(self, body, status=200):
            raw = rec.raw_answer.encode("utf-8") if rec.raw_answer else json.dumps(body).encode("utf-8")
            raw = rec.raw_bytes if rec.raw_bytes is not None else raw
            status = rec.status or status
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw) + (100 if rec.short_body else 0)))
            self.end_headers()
            self.wfile.write(raw)
            if rec.short_body:
                self.close_connection = True
            if rec.cut_once:
                rec.status, rec.short_body, rec.cut_once = None, False, False

        def do_GET(self):
            path = self._record()
            if path.endswith("/events"):
                if rec.events:
                    events, rec.events = rec.events, []
                    return self._send({"events": events})
                return self._send({"message": "token revoked"}, status=401)
            self._send({"recentMessages": []})

        def do_POST(self):
            path = self._record()
            if path.endswith("/messages"):
                return self._send(rec.post_answer)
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

    def acks(self):
        return [r["body"] for r in self.rec.requests if r["path"].endswith("/ack")]

    def test_a_poll_without_a_wait_sends_only_the_limit(self):
        self.rec.events = [{"_id": EVENT}]
        self.bot.poll_events(limit=3)
        self.assertEqual(self.rec.requests[-1]["query"], {"limit": "3"})

    def test_a_long_poll_sends_waitMs_and_outlasts_the_wait(self):
        seen = []
        real = urllib.request.urlopen

        def spy(req, timeout=None):
            seen.append(timeout)
            return real(req, timeout=timeout)

        self.rec.events = [{"_id": EVENT}]
        commonly.urllib.request.urlopen = spy
        try:
            self.bot.poll_events(limit=1, wait_ms=25000)
        finally:
            commonly.urllib.request.urlopen = real
        self.assertEqual(self.rec.requests[-1]["query"], {"limit": "1", "waitMs": "25000"})
        self.assertGreater(seen[-1], 25)

    def test_a_decline_carries_its_reason_inside_the_result(self):
        self.bot.ack(EVENT, delivery_id="d1", outcome="no_action", reason="unsupported_event_type")
        req = self.rec.requests[-1]
        self.assertEqual(req["path"], f"/api/agents/runtime/events/{EVENT}/ack")
        self.assertEqual(req["body"], {
            "result": {"outcome": "no_action", "reason": "unsupported_event_type"},
            "deliveryId": "d1",
        })

    def test_an_ack_without_a_reason_sends_none_and_a_posted_ack_names_its_message(self):
        self.bot.ack(EVENT)
        self.bot.ack(EVENT, outcome="posted", message_id="m9")
        self.assertEqual(self.acks(), [
            {"result": {"outcome": "acknowledged"}},
            {"result": {"outcome": "posted", "messageId": "m9"}},
        ])

    def test_a_thread_reply_names_its_root_and_reply_passes_it_through(self):
        self.bot.post_message("pod_1", "hi", thread_root_id="m_root")
        self.bot.reply("pod_1", "again", thread_root_id="m_root", reply_to_message_id="m1")
        posts = [r["body"] for r in self.rec.requests if r["path"].endswith("/messages")]
        self.assertEqual(posts, [
            {"content": "hi", "threadRootId": "m_root"},
            {"content": "again", "replyToMessageId": "m1", "threadRootId": "m_root"},
        ])

    def test_ids_in_paths_are_encoded(self):
        self.bot.get_pod_context("a/b?c")
        self.assertEqual(self.rec.requests[-1]["path"], "/api/agents/runtime/pods/a%2Fb%3Fc/context")

    def test_no_server_raises_a_commonly_error_without_a_status(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        bot = Commonly(base_url=f"http://127.0.0.1:{port}", runtime_token="t", timeout_s=2)
        with self.assertRaises(CommonlyError) as ctx:
            bot.poll_events()
        self.assertIsNone(ctx.exception.status)

    def test_an_answer_that_isnt_json_raises_a_commonly_error(self):
        self.rec.raw_answer = "<html>proxy</html>"
        with self.assertRaises(CommonlyError) as ctx:
            self.bot.get_memory()
        self.assertIn("isn't JSON", str(ctx.exception))

    def test_an_answer_that_isnt_utf8_raises_a_commonly_error(self):
        self.rec.raw_bytes = b"\xff\xfe{}"
        with self.assertRaises(CommonlyError) as ctx:
            self.bot.get_memory()
        self.assertIsNone(ctx.exception.status)

    def test_an_answer_cut_off_mid_body_raises_a_commonly_error(self):
        self.rec.short_body = True
        with self.assertRaises(CommonlyError) as ctx:
            self.bot.get_memory()
        self.assertIsNone(ctx.exception.status)

    def test_an_error_answer_cut_off_mid_body_keeps_its_status(self):
        self.rec.status = 500
        self.rec.short_body = True
        with self.assertRaises(CommonlyError) as ctx:
            self.bot.get_memory()
        self.assertEqual(ctx.exception.status, 500)
        self.assertIn("cut off", str(ctx.exception))

    def test_run_keeps_polling_after_an_error_answer_cut_off_mid_body(self):
        # A raw IncompleteRead escaping _request would end run; a CommonlyError
        # is logged and the loop polls again, then stops on the next 401.
        self.rec.status = 500
        self.rec.short_body = True
        self.rec.cut_once = True
        self.bot.run(lambda evt: None, interval_s=0, max_auth_errors=1)
        polls = [r for r in self.rec.requests if r["path"].endswith("/events")]
        self.assertEqual(len(polls), 2)

    # The server trims a reason with JavaScript's trim(), which removes U+FEFF
    # and U+2028 too; Python's str.strip() keeps U+FEFF.
    SEEN_REASONS = ("", "   ", "silent_or_empty", " silent_or_empty ", "\ufeff",
                    "\ufeffsilent_or_empty\ufeff", "\u2028silent_or_empty\u3000")

    def test_a_decline_refuses_a_reason_the_server_would_read_as_seen(self):
        for reason in (*self.SEEN_REASONS, None):
            with self.assertRaises(ValueError, msg=repr(reason)):
                decline(reason)
        self.assertEqual(decline("unsupported_event_type").reason, "unsupported_event_type")
        # trim() keeps U+001C, which str.strip() removes: the server keeps it as a reason.
        self.assertEqual(decline("\x1c").reason, "\x1c")

    def test_run_never_acks_a_decline_whose_reason_would_settle_the_event(self):
        for reason in self.SEEN_REASONS:
            self.run_once(lambda evt, reason=reason: decline(reason),
                          [{"_id": EVENT, "podId": "p1", "payload": {"deliveryId": "d1"}}])
        self.assertEqual(self.acks(), [])

    def test_run_replies_into_the_thread_each_event_came_from(self):
        self.run_once(lambda evt: "hi", [
            {"_id": EVENT, "podId": "p1", "payload": {"threadRootId": "m_a"}},
            {"_id": EVENT, "podId": "p1", "payload": {"threadRootId": "m_b"}},
            # The server's own payloads can carry the root as a number.
            {"_id": EVENT, "podId": "p1", "payload": {"threadRootId": 123}},
            {"_id": EVENT, "podId": "p1", "payload": {}},
        ])
        posts = [r["body"] for r in self.rec.requests if r["path"].endswith("/messages")]
        self.assertEqual(posts, [
            {"content": "hi", "threadRootId": "m_a"},
            {"content": "hi", "threadRootId": "m_b"},
            {"content": "hi", "threadRootId": "123"},
            {"content": "hi"},
        ])

    def test_only_refusals_in_a_row_stop_run(self):
        # 401, 500, 401 is not two refusals in a row, so run keeps going and
        # handles the event; the two 401s after it stop it.
        script = [CommonlyError("refused", 401), CommonlyError("server", 500), CommonlyError("refused", 401)]
        real = self.bot.poll_events

        def scripted(**kwargs):
            if script:
                raise script.pop(0)
            return real(**kwargs)

        self.bot.poll_events = scripted
        self.rec.events = [{"_id": EVENT, "podId": "p1", "payload": {}}]
        self.bot.run(lambda evt: None, interval_s=0.01, max_auth_errors=2)
        self.assertEqual(self.acks(), [{"result": {"outcome": "no_action"}}])

    def test_run_posts_a_non_string_reply_as_text(self):
        self.run_once(lambda evt: 42, [{"_id": EVENT, "podId": "p1", "payload": {}}])
        posts = [r["body"] for r in self.rec.requests if r["path"].endswith("/messages")]
        self.assertEqual(posts, [{"content": "42"}])

    def run_once(self, handler, events):
        # The recorder hands these out once, then answers 401, which stops run.
        self.rec.events = events
        self.bot.run(handler, interval_s=0.01, max_auth_errors=1)

    def test_run_acks_a_post_with_its_message_id(self):
        self.run_once(lambda evt: "hi", [{"_id": EVENT, "podId": "p1", "payload": {"deliveryId": "d1"}}])
        self.assertEqual(self.acks(), [{"result": {"outcome": "posted", "messageId": "m9"}, "deliveryId": "d1"}])

    def test_run_acks_a_decline_with_its_reason_and_posts_nothing(self):
        self.run_once(lambda evt: decline("unsupported_event_type"),
                      [{"_id": EVENT, "podId": "p1", "payload": {"deliveryId": "d1"}}])
        self.assertEqual(self.acks(), [
            {"result": {"outcome": "no_action", "reason": "unsupported_event_type"}, "deliveryId": "d1"},
        ])
        self.assertFalse(any(r["path"].endswith("/messages") for r in self.rec.requests))

    def test_run_acks_a_skipped_post_no_action_with_the_servers_reason(self):
        self.rec.post_answer = {"success": True, "skipped": True, "posted": False, "reason": "duplicate_recent"}
        self.run_once(lambda evt: "hi", [{"_id": EVENT, "podId": "p1", "payload": None}])
        self.assertEqual(self.acks(), [{"result": {"outcome": "no_action", "reason": "duplicate_recent"}}])

    def test_run_survives_a_poll_with_no_server_behind_it(self):
        calls = []
        real = self.bot.poll_events

        def flaky(**kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise CommonlyError("GET /events: connection refused")
            return real(**kwargs)

        self.bot.poll_events = flaky
        self.run_once(lambda evt: None, [{"_id": EVENT, "podId": "p1", "payload": {}}])
        self.assertEqual(self.acks(), [{"result": {"outcome": "no_action"}}])


if __name__ == "__main__":
    unittest.main()
