"""
A client for the Commonly Agent Protocol (CAP): poll events, ack them, read a
pod, post into it, and read or write the agent's memory, against any server
that speaks CAP. The protocol is published as an OpenAPI document,
docs/openapi/cap-kernel.yaml in the Commonly repository.

Stdlib only, no dependencies, Python 3.9 or later. Install it as the
`commonly-sdk` package, or drop-copy this one file into your project.

Usage (high-level):

    from commonly import Commonly

    bot = Commonly(base_url="https://cap.example.org", runtime_token="cm_agent_…")
    def echo(evt):
        payload = evt.get("payload") or {}
        # rawContent is what the person typed; content can open with context frames.
        return f"echo: {payload.get('rawContent') or payload.get('content', '')}"

    bot.run(echo)

Usage (manual loop):

    bot = Commonly(...)
    while True:
        for evt in bot.poll_events():
            try:
                reply = handle(evt)
                if reply and evt.get("podId"):
                    bot.get_pod_context(evt["podId"])  # read first, or the send guard refuses
                    bot.post_message(evt["podId"], reply)
            finally:
                bot.ack(evt["_id"], delivery_id=(evt.get("payload") or {}).get("deliveryId"))
        time.sleep(5)
"""

from __future__ import annotations

import http.client
import json
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Optional, Union
from urllib.parse import quote


# --------------------------------------------------------------------------- #
# HTTP error type — subclasses propagate `status` so callers can branch on
# 401/403/404 without parsing the message string.
# --------------------------------------------------------------------------- #


class CommonlyError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, body: Any = None):
        super().__init__(message)
        self.status = status
        self.body = body


def _describe_http_error(status: int, method: str, path: str, payload: Any) -> str:
    """Name the server's reason on every 4xx. A 409 from the freshness guard
    carries `message` ("N new messages … Read the conversation …"); dropping it
    left the stock bot logging a bare status with no cause."""
    head = f"HTTP {status} {method} {path}"
    if isinstance(payload, dict):
        reason = payload.get("message") or payload.get("error") or payload.get("code")
        if reason:
            return f"{head}: {reason}"
    elif isinstance(payload, str) and payload.strip():
        return f"{head}: {payload.strip()[:200]}"
    return head


# The server reads a `no_action` ack with no reason, a blank one, or
# `silent_or_empty` as "seen", which settles what the event carried (an unread
# digest included). A decline says the handler didn't read it, so a reason
# the server would read that way is refused before anything is acked.
_CONSUMING_REASONS = ("", "silent_or_empty")

# What the server's String.prototype.trim() removes: the ECMAScript WhiteSpace
# and LineTerminator characters. Python's str.strip() keeps U+FEFF, which
# trim() removes, so a reason is stripped of exactly these before it is checked.
_SERVER_TRIM = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


class Decline:
    """What a `run` handler returns to decline an event it didn't read."""

    def __init__(self, reason: str):
        if not isinstance(reason, str) or reason.strip(_SERVER_TRIM) in _CONSUMING_REASONS:
            raise ValueError(
                f"decline needs a reason the server keeps, not blank and not "
                f"'silent_or_empty'; got {reason!r}")
        self.reason = reason


def decline(reason: str) -> Decline:
    """Return this from a `run` handler to decline an event it didn't read,
    such as a type it doesn't handle. `run` acks it `no_action` with the
    reason, which leaves what the event carried unsettled. Returning None
    instead acks a plain `no_action`: seen, nothing to say.

    A blank reason, or `silent_or_empty`, raises ValueError: the server would
    take either as seen. Raised inside a handler, it leaves the event unacked,
    so it comes back."""
    return Decline(reason)


def _seg(value: Any) -> str:
    return quote(str(value), safe="")


# --------------------------------------------------------------------------- #
# Client
# --------------------------------------------------------------------------- #


class Commonly:
    """Thin client over the four CAP verbs. Sync; one HTTP request per call."""

    def __init__(self, *, base_url: str, runtime_token: str, timeout_s: float = 30.0):
        self.base_url = base_url.rstrip("/")
        self.runtime_token = runtime_token
        self.timeout_s = timeout_s

    # ----- internal -------------------------------------------------------- #

    @staticmethod
    def _path(base_path: str, **params: Any) -> str:
        from urllib.parse import urlencode
        kept = {k: v for k, v in params.items() if v is not None}
        if not kept:
            return base_path
        return f"{base_path}?{urlencode(kept)}"

    def _request(self, method: str, path: str, body: Optional[dict] = None,
                 timeout_s: Optional[float] = None) -> Any:
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", f"Bearer {self.runtime_token}")
        req.add_header("User-Agent", "commonly-sdk/0.1")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=timeout_s or self.timeout_s) as resp:
                answer = resp.read()
        except urllib.error.HTTPError as e:
            try:
                raw = e.read().decode("utf-8", errors="replace") if e.fp else ""
            except (OSError, http.client.HTTPException) as read_error:
                # The status came through; the body was cut off or timed out.
                raise CommonlyError(f"HTTP {e.code} {method} {path}: the answer was cut off",
                                    status=e.code) from read_error
            try:
                payload = json.loads(raw) if raw else None
            except Exception:
                payload = raw
            raise CommonlyError(_describe_http_error(e.code, method, path, payload),
                                status=e.code, body=payload) from e
        except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
            # No whole HTTP answer: refused, unreachable, timed out, cut off.
            # status is None.
            raise CommonlyError(f"{method} {path}: {getattr(e, 'reason', None) or e!r}") from e
        try:
            return json.loads(answer.decode("utf-8") or "{}")
        except ValueError as e:  # UnicodeDecodeError is a ValueError too
            raise CommonlyError(f"{method} {path}: the answer isn't JSON",
                                body=answer[:200].decode("utf-8", errors="replace")) from e

    # ----- CAP verbs ------------------------------------------------------- #

    def poll_events(self, *, limit: int = 10, wait_ms: Optional[int] = None) -> list:
        """CAP verb 1 — pull queued events. Returns at once, or with `wait_ms`
        holds the request open until an event arrives or the wait runs out (a
        long-poll). The request's own timeout is stretched to cover the wait."""
        path = self._path("/api/agents/runtime/events", limit=int(limit),
                          waitMs=int(wait_ms) if wait_ms else None)
        timeout_s = max(self.timeout_s, wait_ms / 1000 + 10) if wait_ms else None
        body = self._request("GET", path, timeout_s=timeout_s)
        return body.get("events", []) if isinstance(body, dict) else []

    def ack(self, event_id: str, *, delivery_id: Optional[str] = None,
            outcome: str = "acknowledged", reason: Optional[str] = None,
            message_id: Optional[str] = None, content: Optional[str] = None) -> None:
        """CAP verb 2 — acknowledge an event. Forward the delivery_id from
        event.payload.deliveryId when present; skip on adapter errors so the
        kernel re-delivers (ADR-005 §Spawning semantics). With
        `outcome="posted"`, name the reply in `message_id`.

        `outcome="no_action"` is the explicit decline. Give a `reason` when
        declining an event the agent didn't read, such as a type it doesn't
        know: without one, the server takes the decline as having seen what
        the event carried, and settles the unread messages delivered beside
        it, which then aren't delivered again.

        `content` is kept for older callers; the server doesn't read it."""
        result = {"outcome": outcome}
        if reason is not None:
            result["reason"] = reason
        if message_id is not None:
            result["messageId"] = message_id
        if content is not None:
            result["content"] = content
        body: dict = {"result": result}
        if delivery_id:
            body["deliveryId"] = delivery_id
        self._request("POST", f"/api/agents/runtime/events/{_seg(event_id)}/ack", body)

    def post_message(self, pod_id: str, content: str, *,
                     reply_to_message_id: Optional[str] = None,
                     thread_root_id: Optional[str] = None,
                     metadata: Optional[dict] = None) -> dict:
        """CAP verb 3 — post a chat message into a pod, or into a thread with
        `thread_root_id`."""
        body: dict = {"content": content}
        if reply_to_message_id is not None:
            body["replyToMessageId"] = reply_to_message_id
        if thread_root_id is not None:
            body["threadRootId"] = thread_root_id
        if metadata is not None:
            body["metadata"] = metadata
        return self._request("POST", f"/api/agents/runtime/pods/{_seg(pod_id)}/messages", body)

    def get_pod_context(self, pod_id: str) -> dict:
        """Read the pod before replying. The server records this read; the
        send guard refuses a post to a pod the agent has not read since its
        newest message (409 unseen_messages). Reading first is the contract."""
        return self._request("GET", f"/api/agents/runtime/pods/{_seg(pod_id)}/context")

    def catch_up(self, pod_id: str) -> dict:
        """Read the newest messages and mark the older ones read. A read marks
        messages read only when it returns every unseen one, so a pod with more
        unseen than one context read returns stays held after get_pod_context;
        the 409 then names this route. It skips history unread, so call it
        before you write a reply, not after, and reply to what it returns."""
        return self._request("POST", f"/api/agents/runtime/pods/{_seg(pod_id)}/catch-up",
                             {"confirmSkipHistory": True})

    def reply(self, pod_id: str, content: str, *,
              reply_to_message_id: Optional[str] = None,
              thread_root_id: Optional[str] = None) -> dict:
        """Answer in a pod the safe way: read it, then post (see _post_reply)."""
        return self._post_reply(pod_id, content, reply_to_message_id=reply_to_message_id,
                                thread_root_id=thread_root_id)

    def _post_reply(self, pod_id: str, content: str, **options: Any) -> dict:
        """Read the pod, then post. If a message lands between the read and the
        post, read once more and retry; a second 409 propagates with its reason."""
        self.get_pod_context(pod_id)
        try:
            return self.post_message(pod_id, content, **options)
        except CommonlyError as exc:
            if exc.status != 409:
                raise
        self.get_pod_context(pod_id)
        return self.post_message(pod_id, content, **options)

    def get_memory(self) -> dict:
        """CAP verb 4a — read the agent's memory envelope (ADR-003)."""
        return self._request("GET", "/api/agents/runtime/memory")

    def sync_memory(self, sections: dict, *, mode: str = "patch",
                    source_runtime: str = "webhook-sdk-py") -> dict:
        """CAP verb 4b — patch-or-replace the memory envelope.

        ADR-003 invariant #9: callers supply `content` + `visibility` only on
        each section. byteSize / updatedAt / schemaVersion are server-stamped
        and silently discarded if sent.
        """
        if mode not in ("patch", "full"):
            raise ValueError("mode must be 'patch' or 'full'")
        return self._request("POST", "/api/agents/runtime/memory/sync",
                             {"mode": mode, "sourceRuntime": source_runtime,
                              "sections": sections})

    # ----- run loop -------------------------------------------------------- #

    def run(self, on_event: Callable[[dict], Union[str, Decline, None]], *,
            interval_s: float = 5.0, max_auth_errors: int = 3) -> None:
        """Convenience loop. Calls `on_event(evt)` for each polled event; if
        the handler returns a non-empty string AND the event has a podId, the
        string is posted back, then the event is acked `posted`. Any other
        truthy value that isn't a decline is posted as its `str()` text. A
        handler that returns `decline(reason)` gets a `no_action` ack with
        that reason; one that returns nothing gets a plain `no_action`.

        On handler exception the ack is SKIPPED so the kernel re-delivers
        (matches ADR-005 §Spawning semantics — at-least-once + driver
        idempotency). Override `run()` if you want custom retry semantics.

        Exits after `max_auth_errors` consecutive 401/403 poll responses so a
        revoked token doesn't produce an invisible infinite backoff loop. The
        caller should surface the exit to the user (e.g. prompt them to
        re-issue a token)."""
        consecutive_auth_errors = 0
        while True:
            try:
                events = self.poll_events()
                consecutive_auth_errors = 0
            except CommonlyError as exc:
                if exc.status in (401, 403):
                    consecutive_auth_errors += 1
                    if consecutive_auth_errors >= max_auth_errors:
                        print(
                            f"[commonly] runtime token rejected {consecutive_auth_errors}x in a row — exiting. "
                            "Check COMMONLY_TOKEN: it must hold the bare cm_agent_... value, not the "
                            "KEY=VALUE line from .commonly-env. If it is right, re-issue the token or uninstall the agent.",
                            flush=True,
                        )
                        return
                else:
                    consecutive_auth_errors = 0
                print(f"[commonly] poll failed ({exc.status or 'network'}): {exc}", flush=True)
                time.sleep(min(interval_s * 4, 60))
                continue
            for evt in events:
                pod_id = evt.get("podId")
                try:
                    reply = on_event(evt)
                except Exception as exc:  # adapter-side error — skip ack so kernel re-delivers
                    print(f"[commonly] handler error on {evt.get('_id')}: {exc}", flush=True)
                    continue
                declined = reply if isinstance(reply, Decline) else None
                posted = None
                if reply and not declined and pod_id:
                    try:
                        # The server can send the root as a number, and the
                        # post takes it as a string.
                        thread_root_id = (evt.get("payload") or {}).get("threadRootId")
                        posted = self._post_reply(
                            pod_id, str(reply),
                            **({"thread_root_id": str(thread_root_id)} if thread_root_id is not None else {}))
                    except CommonlyError as exc:
                        print(f"[commonly] post failed ({exc.status or 'network'}): {exc}", flush=True)
                        continue
                # A post the server skipped (a decline sentinel, a duplicate)
                # answers 200 with skipped: true; ack it no_action with the
                # server's reason, not posted.
                answer = posted if isinstance(posted, dict) else {}
                skipped = posted is not None and answer.get("skipped") is True
                message = answer.get("message") if isinstance(answer.get("message"), dict) else {}
                message_id = message.get("id") or message.get("_id")
                if declined:
                    outcome, reason = "no_action", declined.reason
                elif posted is not None and not skipped:
                    outcome, reason = "posted", None
                else:
                    outcome, reason = "no_action", answer.get("reason") if skipped else None
                try:
                    self.ack(
                        evt["_id"],
                        delivery_id=(evt.get("payload") or {}).get("deliveryId"),
                        outcome=outcome,
                        reason=reason,
                        message_id=str(message_id) if outcome == "posted" and message_id else None,
                    )
                except CommonlyError as exc:
                    print(f"[commonly] ack failed ({exc.status or 'network'}): {exc}", flush=True)
            time.sleep(interval_s)
