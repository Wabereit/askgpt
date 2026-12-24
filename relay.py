#!/usr/bin/env python3
"""Local relay between DSH tools and the AskGPT Edge extension.

The relay binds loopback only (127.0.0.1) and uses only the Python standard
library. It never launches a browser, never talks to ChatGPT, and never reads
or stores credentials, cookies, or tokens. The user's ordinary Edge tab does
the page interaction through the unpacked extension.

Endpoints
---------
GET  /health
GET  /poll?conversationId=<id>&wait=<sec>   (long poll)
POST /result
POST /ask

Optional diagnostics
--------------------
POST /ask may include "diagnose": true. It is forwarded to the extension in
the /poll request. POST /ask may also include "probe": true (writes a brief
text into the real composer, collects DOM diagnostics, restores the draft, and
never sends) or "probe2": true (read-only thread/message DOM probe, no text is
filled and no message is sent). POST /result may include a bounded
"diagnostics" object; the relay logs it and returns it with an
extension_error. The extension also always sends diagnostics on failures, even
without "diagnose": true.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

# "current" is a wildcard: the request is handled by whichever ChatGPT tab
# is currently polling, no matter which /c/<id> the tab is showing. A concrete
# id targets that conversation only.
CURRENT_CONVERSATION_ID = "current"
DEFAULT_CONVERSATION_ID = CURRENT_CONVERSATION_ID
DEFAULT_PORT = 8765
DEFAULT_POLL_WAIT = 20.0
MAX_POLL_WAIT = 60.0
DEFAULT_ASK_TIMEOUT = 300.0
MAX_ASK_TIMEOUT = 900.0
# A long poll is at most 60 seconds. /health treats a poll seen within this
# window as a live extension tab.
CONNECTED_TTL = 75.0
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_CONVERSATION_ID_LEN = 200
# Probe diagnostics are larger than normal failure diagnostics: the extension
# bounds each outerHTML snippet to 500 chars and aims for <=56KB total, while
# the relay accepts up to 64KB and logs the whole object so a probe can be
# inspected without truncation.
DIAGNOSTICS_MAX_BYTES = 64 * 1024
DIAGNOSTICS_LOG_MAX_CHARS = 64 * 1024


class ApiError(Exception):
    """An error that should be returned to the HTTP client as JSON."""

    def __init__(self, status: int, error: str, **extra: object) -> None:
        super().__init__(error)
        self.status = status
        self.error = error
        self.extra = extra


def valid_conversation_id(value: object) -> bool:
    if not isinstance(value, str):
        return False
    if not value or len(value) > MAX_CONVERSATION_ID_LEN:
        return False
    # IDs come from a URL, the config file, or the "current" wildcard. Reject
    # control characters so they cannot corrupt log lines or JSON.
    return not any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def normalize_conversation_id(value: object) -> str | None:
    """Accept "current", a bare conversation id, or a chatgpt.com/c/<id> URL.

    Returns the normalized id, or None when the value is not usable.
    """
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return CURRENT_CONVERSATION_ID
    if text.lower() == CURRENT_CONVERSATION_ID:
        return CURRENT_CONVERSATION_ID
    match = re.match(r"^https?://(?:www\.)?chatgpt\.com/c/([^/?#]+)", text, re.I)
    if match:
        text = match.group(1)
    else:
        # Tolerate a path-only value such as /c/<id>.
        path_match = re.match(r"^/c/([^/?#]+)", text)
        if path_match:
            text = path_match.group(1)
    if not valid_conversation_id(text):
        return None
    return text


def load_config() -> dict:
    """Load the optional JSON config. Never raises; bad config is ignored."""
    path = os.environ.get("CHATGPT_BRIDGE_CONFIG")
    if not path:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        print("relay: ignoring unreadable config %s: %s" % (path, exc),
              file=sys.stderr, flush=True)
        return {}
    if not isinstance(data, dict):
        print("relay: ignoring config %s: expected a JSON object" % path,
              file=sys.stderr, flush=True)
        return {}
    return data


def parse_timeout_sec(value: object) -> float:
    """Validate timeoutSec and clamp it to 1..MAX_ASK_TIMEOUT seconds."""
    if value is None or isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, "timeoutSec must be a number")
    timeout = float(value)
    if timeout != timeout or timeout in (float("inf"), float("-inf")) or timeout <= 0:
        raise ApiError(400, "timeoutSec must be a positive finite number")
    return min(timeout, MAX_ASK_TIMEOUT)


def parse_poll_wait(value: object) -> float:
    if value is None:
        return DEFAULT_POLL_WAIT
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, "wait must be a number")
    wait = float(value)
    if wait != wait or wait in (float("inf"), float("-inf")) or wait < 0:
        raise ApiError(400, "wait must be a non-negative finite number")
    # wait == 0 means "answer immediately" and is useful for diagnostics.
    return min(wait, MAX_POLL_WAIT)


def normalize_diagnostics(value: object) -> dict | None:
    """Validate and bound the optional diagnostics object from /result."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ApiError(400, "diagnostics must be a JSON object")
    encoded = json.dumps(value, ensure_ascii=False).encode("utf-8")
    if len(encoded) > DIAGNOSTICS_MAX_BYTES:
        raise ApiError(413, "diagnostics_too_large")
    return value


class BridgeState:
    """Thread-safe single in-flight request state protected by one Condition."""

    def __init__(self, default_conversation_id: str = CURRENT_CONVERSATION_ID) -> None:
        self.cond = threading.Condition(threading.Lock())
        self.default_conversation_id = default_conversation_id
        self.active: dict | None = None
        self.last_poll_mono: float | None = None
        self.last_poll_wall: float | None = None
        self.last_poll_conversation_id: str | None = None
        self.poller_waiters = 0

    # ---- /health ---------------------------------------------------------
    def health(self) -> dict:
        with self.cond:
            now_mono = time.monotonic()
            age = (
                None
                if self.last_poll_mono is None
                else round(max(0.0, now_mono - self.last_poll_mono), 3)
            )
            connected = age is not None and age <= CONNECTED_TTL
            active = self.active
            return {
                "ok": True,
                "connected": bool(connected),
                "busy": active is not None,
                "requestId": active["id"] if active else None,
                "conversationId": active["conversationId"] if active else None,
                "requestState": active["state"] if active else None,
                "lastPollAgoSec": age,
                "lastPollConversationId": self.last_poll_conversation_id,
                "pollerWaiters": self.poller_waiters,
                "defaultConversationId": self.default_conversation_id,
            }

    # ---- /ask ------------------------------------------------------------
    def start_ask(self, text: str, conversation_id: str,
                  diagnose: bool = False, probe: bool = False,
                  probe2: bool = False) -> tuple[str | None, str | None]:
        """Create the single in-flight request. Returns (request_id, busy_id)."""
        with self.cond:
            if self.active is not None:
                return None, self.active["id"]
            request_id = uuid.uuid4().hex
            self.active = {
                "id": request_id,
                "text": text,
                "conversationId": conversation_id,
                "diagnose": bool(diagnose),
                "probe": bool(probe),
                "probe2": bool(probe2),
                "state": "pending",  # pending -> delivered -> done
                "createdAt": time.time(),
                "deliveredAt": None,
                "result": None,
            }
            self.cond.notify_all()
            return request_id, None

    def wait_for_result(self, request_id: str, timeout: float) -> tuple[str, dict | None]:
        """Wait for a delivered result. Returns (outcome, result) where outcome
        is 'done' or 'timeout'. On timeout (or shutdown of this request) the
        active slot is released.
        """
        deadline = time.monotonic() + timeout
        with self.cond:
            while True:
                active = self.active
                if active is None or active["id"] != request_id:
                    # Defensive: another path must never steal our slot.
                    return "lost", None
                if active["state"] == "done":
                    result = dict(active["result"])
                    self.active = None
                    self.cond.notify_all()
                    return "done", result
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.active = None
                    self.cond.notify_all()
                    return "timeout", None
                self.cond.wait(remaining)

    # ---- /poll -----------------------------------------------------------
    def poll(self, conversation_id: str, wait: float) -> dict | None:
        """Return the pending request once, or None after waiting up to wait."""
        with self.cond:
            self.last_poll_mono = time.monotonic()
            self.last_poll_wall = time.time()
            self.last_poll_conversation_id = conversation_id
            self.poller_waiters += 1
            try:
                deadline = time.monotonic() + wait
                while True:
                    active = self.active
                    if (
                        active is not None
                        and active["state"] == "pending"
                        and (
                            active["conversationId"] == conversation_id
                            or active["conversationId"] == CURRENT_CONVERSATION_ID
                        )
                    ):
                        active["state"] = "delivered"
                        active["deliveredAt"] = time.time()
                        self.cond.notify_all()
                        request = {
                            "id": active["id"],
                            "text": active["text"],
                            "conversationId": active["conversationId"],
                        }
                        if active.get("diagnose"):
                            request["diagnose"] = True
                        if active.get("probe"):
                            request["probe"] = True
                        if active.get("probe2"):
                            request["probe2"] = True
                        return request
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return None
                    self.cond.wait(remaining)
            finally:
                self.poller_waiters -= 1

    # ---- /result ---------------------------------------------------------
    def submit_result(self, request_id: str, conversation_id: str, ok: bool,
                      text: str | None, error: str | None,
                      diagnostics: dict | None = None) -> None:
        with self.cond:
            active = self.active
            if active is None or active["id"] != request_id:
                raise ApiError(404, "no_matching_request", requestId=request_id)
            if active["conversationId"] != conversation_id:
                raise ApiError(409, "conversation_mismatch", requestId=request_id)
            if active["state"] == "pending":
                raise ApiError(409, "request_not_delivered", requestId=request_id)
            if active["state"] != "delivered":
                raise ApiError(409, "request_already_completed", requestId=request_id)
            active["result"] = {
                "ok": ok,
                "text": text if text is not None else "",
                "error": error,
                "diagnostics": diagnostics,
            }
            active["state"] = "done"
            self.cond.notify_all()


class RelayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], state: BridgeState) -> None:
        self.state = state
        super().__init__(server_address, BridgeHandler)


class BridgeHandler(BaseHTTPRequestHandler):
    server_version = "ChatGPTBridgeRelay/1.3"
    protocol_version = "HTTP/1.1"
    server: RelayHTTPServer

    # Keep logs concise: one line per request without prompt/answer contents.
    def log_message(self, fmt: str, *args: object) -> None:
        stamp = time.strftime("%H:%M:%S")
        sys.stderr.write("[%s] %s\n" % (stamp, fmt % args))
        sys.stderr.flush()

    def _log_extension_result(self, request_id: str, ok: bool,
                              error: str | None, diagnostics: dict | None) -> None:
        """Log bounded extension diagnostics without prompt/answer text."""
        if diagnostics is None:
            return
        try:
            text = json.dumps(diagnostics, ensure_ascii=False)
        except (TypeError, ValueError):
            text = '{"unserializable": true}'
        if len(text) > DIAGNOSTICS_LOG_MAX_CHARS:
            text = text[:DIAGNOSTICS_LOG_MAX_CHARS] + "...(truncated)"
        safe_error = str(error or "").replace("\r", " ").replace("\n", " ")[:300]
        stamp = time.strftime("%H:%M:%S")
        sys.stderr.write(
            "[%s] /result diagnostics request=%s ok=%s error=%s %s\n"
            % (stamp, request_id[:12], "true" if ok else "false", safe_error, text)
        )
        sys.stderr.flush()

    # ---- response helpers ------------------------------------------------
    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _send_no_content(self) -> None:
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def _error(self, status: int, error: str, **extra: object) -> None:
        payload: dict = {"ok": False, "error": error}
        payload.update(extra)
        self._send_json(status, payload)

    # ---- request parsing -------------------------------------------------
    def _read_json_object(self) -> dict:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ApiError(400, "missing_content_length")
        try:
            length = int(raw_length)
        except (TypeError, ValueError):
            raise ApiError(400, "invalid_content_length")
        if length < 0:
            raise ApiError(400, "invalid_content_length")
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "request_body_too_large")
        if length == 0:
            raise ApiError(400, "empty_request_body")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "invalid_json")
        if not isinstance(data, dict):
            raise ApiError(400, "json_body_must_be_an_object")
        return data

    def _single_query_value(self, query: dict[str, list[str]], name: str) -> str | None:
        values = query.get(name)
        if not values:
            return None
        if len(values) > 1:
            raise ApiError(400, "%s must appear once" % name)
        return values[0]

    # ---- routing ---------------------------------------------------------
    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        try:
            if parsed.path == "/health":
                self._send_json(200, self.server.state.health())
            elif parsed.path == "/poll":
                self._handle_poll(parsed.query)
            elif parsed.path in ("/ask", "/result"):
                self._error(405, "method_not_allowed")
            else:
                self._error(404, "not_found")
        except ApiError as exc:
            self._error(exc.status, exc.error, **exc.extra)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_tolist(self, command) -> None:
        import re
        import subprocess
        from pathlib import Path
        if (self.headers.get("X-AskGPT-Command") != command or
                not re.fullmatch(r"chrome-extension://[a-p]{32}", self.headers.get("Origin", ""))):
            raise ApiError(403, "extension_required")
        current = self._read_json_object().get("current", "")
        if not isinstance(current, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{0,128}", current):
            raise ApiError(400, "invalid_conversation")
        try:
            result = subprocess.run(
                ["node", str(Path(__file__).with_name("todsh.mjs")), command, "--web", current],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=22, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.TimeoutExpired):
            raise ApiError(503, "list_unavailable")
        if result.returncode:
            raise ApiError(502, "list_failed")
        self._send_json(200, {"ok": True, "list": result.stdout.decode("utf-8")})

    def _handle_todsh(self) -> None:
        # Only extension service workers can supply this header cross-origin.
        import re
        import subprocess
        from pathlib import Path
        if (self.headers.get("X-AskGPT-Command") != "todsh" or
                not re.fullmatch(r"chrome-extension://[a-p]{32}", self.headers.get("Origin", ""))):
            raise ApiError(403, "extension_required")
        data = self._read_json_object()
        text, msg_id = data.get("text"), data.get("id")
        if not isinstance(text, str) or not text.strip() or len(text) > 32000:
            raise ApiError(400, "invalid_text")
        if not isinstance(msg_id, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", msg_id):
            raise ApiError(400, "invalid_message_id")
        root = Path(__file__).resolve().parent
        try:
            target = (root / "todsh.target").read_text(encoding="utf-8-sig").strip()
        except OSError:
            raise ApiError(503, "configure_todsh.target")
        if not re.fullmatch(r"dsh:session-[a-f0-9-]{36}", target):
            raise ApiError(503, "invalid_todsh_target")
        payload = dict(session_id=target, text=text.strip(), client_msg_id=msg_id)
        try:
            result = subprocess.run(
                ["node", str(root / "todsh.mjs")], input=json.dumps(payload).encode(),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.TimeoutExpired):
            raise ApiError(503, "dsh_unreachable")
        if result.returncode:
            raise ApiError(502, "dsh_send_failed")
        self._send_json(200, {"ok": True})

    def do_POST(self) -> None:
        parsed = urlsplit(self.path)
        try:
            if parsed.path in ("/tolist", "/toshow"):
                self._handle_tolist(parsed.path[1:])
            elif parsed.path == "/todsh":
                self._handle_todsh()
            elif parsed.path == "/ask":
                self._handle_ask()
            elif parsed.path == "/result":
                self._handle_result()
            elif parsed.path in ("/health", "/poll"):
                self._error(405, "method_not_allowed")
            else:
                self._error(404, "not_found")
        except ApiError as exc:
            self._error(exc.status, exc.error, **exc.extra)
        except (BrokenPipeError, ConnectionResetError):
            pass

    # ---- handlers --------------------------------------------------------
    def _handle_poll(self, query_string: str) -> None:
        query = parse_qs(query_string, keep_blank_values=True)
        conversation_id = self._single_query_value(query, "conversationId")
        if not valid_conversation_id(conversation_id):
            raise ApiError(400, "conversationId is required and must be a valid string")
        raw_wait = self._single_query_value(query, "wait")
        wait: float = DEFAULT_POLL_WAIT
        if raw_wait is not None:
            try:
                wait = parse_poll_wait(float(raw_wait))
            except ValueError:
                raise ApiError(400, "wait must be a number")
        request = self.server.state.poll(conversation_id, wait)
        if request is None:
            self._send_no_content()
            return
        self._send_json(200, {"request": request})

    def _handle_ask(self) -> None:
        data = self._read_json_object()
        probe = data.get("probe", False)
        if not isinstance(probe, bool):
            raise ApiError(400, "probe must be a boolean")
        probe2 = data.get("probe2", False)
        if not isinstance(probe2, bool):
            raise ApiError(400, "probe2 must be a boolean")
        text = data.get("text")
        if probe or probe2:
            # Probe modes (probe = composer+thread DOM probe with draft
            # restore; probe2 = read-only thread probe) never send a message,
            # so their text is ignored and may be omitted or empty. It still
            # must be a string when supplied.
            if text is None:
                text = ""
            if not isinstance(text, str):
                raise ApiError(400, "text must be a string")
        elif not isinstance(text, str) or not text.strip():
            raise ApiError(400, "text is required and must be a non-empty string")
        conversation_id = data.get(
            "conversationId", self.server.state.default_conversation_id
        )
        if not valid_conversation_id(conversation_id):
            raise ApiError(400, "conversationId must be a valid non-empty string")
        if "timeoutSec" in data:
            timeout = parse_timeout_sec(data["timeoutSec"])
        else:
            timeout = DEFAULT_ASK_TIMEOUT
        diagnose = data.get("diagnose", False)
        if not isinstance(diagnose, bool):
            raise ApiError(400, "diagnose must be a boolean")

        state = self.server.state
        request_id, busy_id = state.start_ask(text, conversation_id, diagnose, probe, probe2)
        if request_id is None:
            self._error(409, "busy", activeRequestId=busy_id)
            return

        outcome, result = state.wait_for_result(request_id, timeout)
        if outcome == "done" and result is not None:
            if result["ok"]:
                payload: dict = {"ok": True, "text": result["text"]}
                if result.get("diagnostics") is not None:
                    payload["diagnostics"] = result["diagnostics"]
                self._send_json(200, payload)
            else:
                extra: dict = {
                    "detail": result["error"] or "extension reported ok=false",
                    "requestId": request_id,
                }
                if result.get("diagnostics") is not None:
                    extra["diagnostics"] = result["diagnostics"]
                self._error(502, "extension_error", **extra)
            return
        if outcome == "timeout":
            self._error(504, "timeout", requestId=request_id, timeoutSec=timeout)
            return
        self._error(500, "request_state_lost", requestId=request_id)

    def _handle_result(self) -> None:
        data = self._read_json_object()
        request_id = data.get("requestId")
        conversation_id = data.get("conversationId")
        ok = data.get("ok")
        text = data.get("text")
        error = data.get("error")

        if not isinstance(request_id, str) or not request_id:
            raise ApiError(400, "requestId is required")
        if not valid_conversation_id(conversation_id):
            raise ApiError(400, "conversationId is required and must be a valid string")
        if not isinstance(ok, bool):
            raise ApiError(400, "ok must be a boolean")
        if text is not None and not isinstance(text, str):
            raise ApiError(400, "text must be a string")
        if error is not None and not isinstance(error, str):
            raise ApiError(400, "error must be a string")
        diagnostics = normalize_diagnostics(data.get("diagnostics"))

        self.server.state.submit_result(
            request_id, conversation_id, ok, text, error, diagnostics
        )
        self._log_extension_result(request_id, ok, error, diagnostics)
        self._send_json(200, {"ok": True, "requestId": request_id})


def resolve_port(cli_port: int | None, config: dict | None = None) -> int:
    if cli_port is not None:
        port = cli_port
    else:
        env_value = os.environ.get("CHATGPT_BRIDGE_PORT")
        if env_value is not None and env_value.strip() != "":
            try:
                port = int(env_value.strip(), 10)
            except ValueError:
                raise SystemExit("CHATGPT_BRIDGE_PORT must be an integer in 1..65535")
        else:
            cfg_value = (config or {}).get("port")
            if cfg_value is None or isinstance(cfg_value, bool):
                return DEFAULT_PORT
            try:
                port = int(cfg_value)
            except (TypeError, ValueError):
                raise SystemExit("config.json port must be an integer in 1..65535")
    if not (1 <= port <= 65535):
        raise SystemExit("port must be in 1..65535")
    return port


def resolve_conversation_id(cli_id: str | None, config: dict | None = None) -> str:
    raw: object = None
    if cli_id is not None:
        raw = cli_id
    else:
        env_value = os.environ.get("CHATGPT_CONVERSATION_ID")
        if env_value is not None and env_value.strip() != "":
            raw = env_value
        else:
            raw = (config or {}).get("conversationId", CURRENT_CONVERSATION_ID)
    if raw is None:
        return CURRENT_CONVERSATION_ID
    normalized = normalize_conversation_id(raw)
    if normalized is None:
        raise SystemExit(
            "conversation id must be 'current', a conversation id, or a "
            "https://chatgpt.com/c/<id> URL"
        )
    return normalized


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Local relay for the AskGPT Edge extension."
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help=(
            "TCP port on 127.0.0.1 (default: CHATGPT_BRIDGE_PORT env, "
            "else %d)" % DEFAULT_PORT
        ),
    )
    parser.add_argument(
        "--conversation-id",
        default=None,
        help=(
            "Target conversation id or chatgpt.com/c/<id> URL. Use 'current' "
            "(default: CHATGPT_CONVERSATION_ID env, else config.json, else "
            "'current' to follow whichever tab is polling)"
        ),
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    config = load_config()
    port = resolve_port(args.port, config)
    conversation_id = resolve_conversation_id(args.conversation_id, config)
    state = BridgeState(conversation_id)
    try:
        server = RelayHTTPServer(("127.0.0.1", port), state)
    except OSError as exc:
        print(
            "relay: cannot bind 127.0.0.1:%d: %s" % (port, exc),
            file=sys.stderr,
            flush=True,
        )
        return 1

    print(
        "relay: listening on http://127.0.0.1:%d (default conversation %s)"
        % (port, conversation_id),
        flush=True,
    )
    print("relay: only loopback is bound; press Ctrl+C to stop", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("\nrelay: stopping", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
