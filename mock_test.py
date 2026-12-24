#!/usr/bin/env python3
"""Self-test for relay.py using only HTTP requests (a mock Edge extension).

No browser is launched. A temporary relay process is started on a free
127.0.0.1 port, exercised over HTTP, and always stopped in a finally block.
The real Edge extension is NOT tested here.
"""

from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import tempfile
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RELAY = ROOT / "relay.py"
TARGET_CONVERSATION_ID = "11111111-2222-4333-8444-555555555555"

# Ignore any system/Internet proxy for loopback requests.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def decode_body(raw: bytes):
    if not raw:
        return None
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"raw": text}


def http(method: str, port: int, path: str, body=None, *, raw=False, timeout=15.0):
    """Send one HTTP request. Returns (status, decoded_json_or_None, headers)."""
    data = None
    headers = {}
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        if raw:
            data = body
        else:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        "http://127.0.0.1:%d%s" % (port, path),
        data=data,
        headers=headers,
        method=method,
    )
    try:
        with OPENER.open(request, timeout=timeout) as response:
            return response.status, decode_body(response.read()), dict(response.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, decode_body(exc.read()), dict(exc.headers)


class RelayProcess:
    def __init__(self, port: int, *, use_cli: bool = True, env_extra=None) -> None:
        self.port = port
        self.use_cli = use_cli
        self.env_extra = env_extra or {}
        self.proc: subprocess.Popen | None = None
        self.log_path = ROOT / (".relay-test-%d.log" % port)
        self._log_handle = None
        self.log_text = ""

    def start(self) -> None:
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env.update(self.env_extra)
        args = [sys.executable, "-u", str(RELAY)]
        if self.use_cli:
            args += ["--port", str(self.port)]
        self._log_handle = open(self.log_path, "w", encoding="utf-8")
        self.proc = subprocess.Popen(
            args,
            cwd=str(ROOT),
            env=env,
            stdout=self._log_handle,
            stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + 8.0
        last_error = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                self.stop()
                raise RuntimeError(
                    "relay exited early (code %s):\n%s"
                    % (self.proc.returncode, self.log_text)
                )
            try:
                status, data, _ = http("GET", self.port, "/health", timeout=2.0)
                if status == 200 and isinstance(data, dict) and data.get("ok") is True:
                    return
            except Exception as exc:  # connection refused while starting
                last_error = exc
            time.sleep(0.1)
        self.stop()
        raise RuntimeError(
            "relay did not become ready on port %d (%s):\n%s"
            % (self.port, last_error, self.log_text)
        )

    def stop(self) -> None:
        proc = self.proc
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if self._log_handle is not None:
            self._log_handle.close()
            self._log_handle = None
        try:
            self.log_text = self.log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            self.log_text = ""
        try:
            self.log_path.unlink()
        except OSError:
            pass


class AskThread:
    """Runs POST /ask in a background thread so tests can drive /poll + /result."""

    def __init__(self, port: int, payload: dict, *, timeout: float = 20.0) -> None:
        self.port = port
        self.payload = payload
        self.timeout = timeout
        self.result = None
        self.exception = None
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> "AskThread":
        self.thread.start()
        return self

    def _run(self) -> None:
        try:
            self.result = http(
                "POST", self.port, "/ask", self.payload, timeout=self.timeout
            )
        except Exception as exc:  # pragma: no cover - reported by join()
            self.exception = exc

    def alive(self) -> bool:
        return self.thread.is_alive()

    def join(self, timeout: float = 10.0):
        self.thread.join(timeout)
        if self.thread.is_alive():
            raise AssertionError("/ask thread is still waiting after %.1fs" % timeout)
        if self.exception is not None:
            raise self.exception
        status, data, _headers = self.result
        return status, data


def wait_for_busy(port: int, expected: bool, timeout: float = 4.0) -> dict:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        status, data, _ = http("GET", port, "/health", timeout=2.0)
        assert status == 200, "health returned HTTP %s" % status
        last = data
        if data.get("busy") is expected:
            return data
        time.sleep(0.05)
    raise AssertionError("health busy did not become %s: %r" % (expected, last))


def poll_for_request(port: int, conversation_id: str, wait: float = 5.0):
    status, data, _ = http(
        "GET",
        port,
        "/poll?conversationId=%s&wait=%s" % (conversation_id, wait),
        timeout=wait + 8.0,
    )
    if status != 200:
        raise AssertionError("expected /poll HTTP 200, got %s %r" % (status, data))
    assert isinstance(data, dict) and "request" in data, "missing request: %r" % (data,)
    return data["request"]


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

def test_health_initial(port: int) -> str:
    status, data, headers = http("GET", port, "/health")
    assert status == 200, status
    assert isinstance(data, dict), data
    assert data.get("ok") is True, data
    assert data.get("connected") is False, data
    assert data.get("busy") is False, data
    assert data.get("defaultConversationId") == TARGET_CONVERSATION_ID, data
    assert headers.get("Content-Type", "").startswith("application/json"), headers
    return "GET /health -> 200, connected=false, busy=false"


def test_poll_timeout_204(port: int) -> str:
    conversation_id = "no-pending-request-conversation"
    started = time.monotonic()
    status, data, _ = http(
        "GET",
        port,
        "/poll?conversationId=%s&wait=0.5" % conversation_id,
        timeout=5.0,
    )
    elapsed = time.monotonic() - started
    assert status == 204, "expected 204, got %s %r" % (status, data)
    assert 0.4 <= elapsed <= 2.5, "long poll returned after %.2fs" % elapsed
    return "GET /poll with no pending request -> 204 after %.2fs" % elapsed


def test_success_flow(port: int) -> str:
    ask = AskThread(
        port,
        {"text": "mock question: what is 1+1?", "timeoutSec": 10},
        timeout=15.0,
    ).start()

    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert set(request.keys()) >= {"id", "text", "conversationId"}, request
    assert request["text"] == "mock question: what is 1+1?", request
    assert request["conversationId"] == TARGET_CONVERSATION_ID, request
    assert isinstance(request["id"], str) and request["id"], request

    # The same request must never be delivered twice.
    status2, data2, _ = http(
        "GET",
        port,
        "/poll?conversationId=%s&wait=0" % TARGET_CONVERSATION_ID,
        timeout=5.0,
    )
    assert status2 == 204, "second poll returned %s %r" % (status2, data2)

    _, health, _ = http("GET", port, "/health")
    assert health["busy"] is True, health
    assert health["connected"] is True, health
    assert health["requestState"] == "delivered", health
    assert health["requestId"] == request["id"], health

    status3, data3, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "2 (mock assistant reply)",
        },
        timeout=5.0,
    )
    assert status3 == 200 and data3.get("ok") is True, (status3, data3)

    status4, data4 = ask.join(10.0)
    assert status4 == 200, (status4, data4)
    assert data4.get("ok") is True, data4
    assert data4.get("text") == "2 (mock assistant reply)", data4

    _, health2, _ = http("GET", port, "/health")
    assert health2["busy"] is False, health2
    return "default conversationId; one delivery; /ask -> 200 text=%r" % data4["text"]


def test_diagnostics_roundtrip(port: int) -> str:
    diagnostics = {
        "version": 1,
        "phase": "result",
        "composer": {"found": True, "textLength": 0},
        "sendButton": {
            "found": True,
            "disabled": False,
            "ariaLabel": "Send prompt",
            "dataTestid": "send-button",
        },
        "assistantCount": 2,
        "sendConfirmation": {"confirmed": True, "composerCleared": True},
    }
    ask = AskThread(
        port,
        {"text": "diagnostic probe", "timeoutSec": 10, "diagnose": True},
        timeout=15.0,
    ).start()
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert request.get("diagnose") is True, request
    status_r, data_r, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "diagnostic reply",
            "diagnostics": diagnostics,
        },
        timeout=5.0,
    )
    assert status_r == 200 and data_r.get("ok") is True, (status_r, data_r)
    status_a, data_a = ask.join(10.0)
    assert status_a == 200, (status_a, data_a)
    assert data_a.get("text") == "diagnostic reply", data_a
    assert data_a.get("diagnostics") == diagnostics, data_a
    wait_for_busy(port, False)
    return "diagnose=true forwarded in /poll; /result diagnostics returned in /ask 200"


def test_probe_roundtrip(port: int) -> str:
    """Mock extension: /ask {"probe": true} (no text needed) -> /poll carries
    probe=true -> extension-style /result with a large DOM-probe diagnostics
    object -> /ask 200 with diagnostics, and the relay log contains the full
    probe JSON. This mocks the extension; no browser is started.
    """
    diagnostics = {
        "version": 1,
        "phase": "probe",
        "probe": {
            "probeVersion": 1,
            "pagePath": "/c/" + TARGET_CONVERSATION_ID,
            "composer": {
                "found": True,
                "tag": "div",
                "className": "ProseMirror",
                "matchedComposerSelectors": ['div.ProseMirror[contenteditable="true"]'],
                "outerHTML": '<div class="ProseMirror" contenteditable="true">bridge probe</div>',
            },
            "composerAncestors": [{"level": 1, "tag": "form", "outerHTML": "<form>..."}],
            "form": {"found": True, "tag": "form", "outerHTML": "<form>...</form>"},
            "footer": {"found": False},
            "nearbyTotal": 2,
            "nearbyElements": [
                {
                    "tag": "button",
                    "type": "submit",
                    "ariaLabel": "发送",
                    "dataTestid": "composer-submit-button",
                    "disabled": False,
                    "outerHTML": '<button type="submit" aria-label="发送">...</button>',
                },
                {
                    "tag": "a",
                    "ariaLabel": "上传文件",
                    "outerHTML": '<a aria-label="上传文件">...</a>',
                },
            ],
            "messageStructure": {
                "article": {"selector": "article", "count": 2, "visibleCount": 2, "sample": {"outerHTML": "x" * 40000}},
                "conversationTurn": {"selector": '[data-testid^="conversation-turn"]', "count": 0},
                "dataMessageAuthorRole": {"selector": "[data-message-author-role]", "count": 2},
                "classMessage": {"selector": '[class*="message" i]', "count": 0},
                "classTurn": {"selector": '[class*="turn" i]', "count": 0},
            },
            "authorRoleCounts": {"user": 1, "assistant": 1},
            "prosemirror": {"totalCount": 1, "hitComposerIndex": 0, "editors": []},
            "restore": {
                "cleared": True,
                "restored": True,
                "finalMatchesOriginal": True,
                "originalTextWasEmpty": True,
            },
            "warnings": [],
        },
    }
    ask = AskThread(
        port,
        {"probe": True, "timeoutSec": 10},
        timeout=15.0,
    ).start()
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert request.get("probe") is True, request
    assert request.get("text") == "", request
    assert "diagnose" not in request, request
    status_r, data_r, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "DOM probe complete (no message sent); probe data is in diagnostics.probe",
            "diagnostics": diagnostics,
        },
        timeout=5.0,
    )
    assert status_r == 200 and data_r.get("ok") is True, (status_r, data_r)
    status_a, data_a = ask.join(10.0)
    assert status_a == 200, (status_a, data_a)
    assert data_a.get("ok") is True, data_a
    assert data_a.get("text", "").startswith("DOM probe complete (no message sent)"), data_a
    assert data_a.get("diagnostics") == diagnostics, "probe diagnostics changed in /ask"
    wait_for_busy(port, False)

    log_path = ROOT / (".relay-test-%d.log" % port)
    log_text = ""
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        try:
            log_text = log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            log_text = ""
        if '"probeVersion": 1' in log_text:
            break
        time.sleep(0.05)
    probe_lines = [
        line
        for line in log_text.splitlines()
        if "/result diagnostics" in line and '"phase": "probe"' in line
    ]
    assert probe_lines, "probe diagnostics line missing from relay log"
    assert '"probeVersion": 1' in probe_lines[0], probe_lines[0][:300]
    assert "...(truncated)" not in probe_lines[0] and "x" * 40000 in probe_lines[0], (
        "40KB probe diagnostics were truncated in relay log"
    )
    return (
        "probe=true with omitted text forwarded in /poll; 40KB diagnostics returned in /ask 200 "
        "and logged in full (no send performed by relay)"
    )


def test_probe2_roundtrip(port: int) -> str:
    """Mock extension: /ask {"probe2": true} (no text needed, no send) ->
    /poll carries probe2=true -> extension-style /result with a large read-only
    thread-probe diagnostics object -> /ask 200 with diagnostics and full log.
    This mocks the extension; no browser is started.
    """
    diagnostics = {
        "version": 1,
        "phase": "probe2",
        "threadProbe": {
            "probeVersion": 2,
            "pagePath": "/c/" + TARGET_CONVERSATION_ID,
            "composer": {"found": True, "ariaLabel": "询问 ChatGPT"},
            "writingBlockCount": 3,
            "visibleWritingBlockCount": 3,
            "writingBlocks": [
                {
                    "index": 0,
                    "roleGuess": "assistant",
                    "textPreview": "bridge ok",
                    "outerHTML": "y" * 40000,
                },
                {
                    "index": 1,
                    "roleGuess": "user",
                    "textPreview": "请只回复：bridge ok",
                },
            ],
            "threadRoot": {"found": True, "directChildCount": 3},
            "roleSelectorCounts": {
                "article": 0,
                '[data-testid^="conversation-turn"]': 0,
                "[data-message-author-role]": 0,
            },
            "warnings": [],
        },
    }
    ask = AskThread(
        port,
        {"probe2": True, "timeoutSec": 10},
        timeout=15.0,
    ).start()
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert request.get("probe2") is True, request
    assert request.get("text") == "", request
    assert "probe" not in request, request
    assert "diagnose" not in request, request
    status_r, data_r, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "Read-only DOM probe2 complete (no message sent, composer untouched); probe data is in diagnostics.threadProbe",
            "diagnostics": diagnostics,
        },
        timeout=5.0,
    )
    assert status_r == 200 and data_r.get("ok") is True, (status_r, data_r)
    status_a, data_a = ask.join(10.0)
    assert status_a == 200, (status_a, data_a)
    assert data_a.get("ok") is True, data_a
    assert data_a.get("text", "").startswith("Read-only DOM probe2 complete"), data_a
    assert data_a.get("diagnostics") == diagnostics, "probe2 diagnostics changed in /ask"
    wait_for_busy(port, False)

    log_path = ROOT / (".relay-test-%d.log" % port)
    log_text = ""
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        try:
            log_text = log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            log_text = ""
        if '"probeVersion": 2' in log_text:
            break
        time.sleep(0.05)
    probe_lines = [
        line
        for line in log_text.splitlines()
        if "/result diagnostics" in line and '"phase": "probe2"' in line
    ]
    assert probe_lines, "probe2 diagnostics line missing from relay log"
    assert '"probeVersion": 2' in probe_lines[0], probe_lines[0][:300]
    assert "...(truncated)" not in probe_lines[0] and "y" * 40000 in probe_lines[0], (
        "40KB probe2 diagnostics were truncated in relay log"
    )
    return (
        "probe2=true with omitted text forwarded in /poll; 40KB thread-probe diagnostics "
        "returned in /ask 200 and logged in full (relay performs no send)"
    )


def test_send_not_confirmed_fast_failure(port: int) -> str:
    """Mock the extension's send_not_confirmed failure and prove /ask does not
    sit until timeout. The real 8-second confirmation window is in content.js
    and is not exercised by this browser-less test.
    """
    diagnostics = {
        "version": 1,
        "phase": "send",
        "composer": {"found": True, "isContentEditable": True, "textLength": 8},
        "sendButton": {
            "found": True,
            "disabled": False,
            "ariaLabel": "Send prompt",
            "dataTestid": "send-button",
        },
        "sendConfirmation": {
            "confirmed": False,
            "composerCleared": False,
            "newUserTurn": False,
            "stopButtonVisible": False,
        },
        "sendAttempts": [
            "button_click",
            "enter_key",
            "form_request_submit",
            "button_pointer_sequence",
        ],
    }
    error_text = (
        "send_not_confirmed: no send confirmation within 8s; "
        "attempts=button_click,enter_key,form_request_submit,button_pointer_sequence; "
        "composerCleared=false; newUserTurn=false; stop=false; "
        "sendButton=found"
    )
    ask = AskThread(
        port,
        {"text": "bridge ok", "timeoutSec": 15},
        timeout=20.0,
    ).start()
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    started = time.monotonic()
    status_r, data_r, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": False,
            "error": error_text,
            "diagnostics": diagnostics,
        },
        timeout=5.0,
    )
    assert status_r == 200 and data_r.get("ok") is True, (status_r, data_r)
    status_a, data_a = ask.join(10.0)
    elapsed = time.monotonic() - started
    assert status_a == 502, (status_a, data_a)
    assert data_a.get("ok") is False and data_a.get("error") == "extension_error", data_a
    assert data_a.get("detail", "").startswith("send_not_confirmed:"), data_a
    assert data_a.get("diagnostics") == diagnostics, data_a
    assert elapsed < 3.0, "send_not_confirmed failure took %.2fs" % elapsed
    wait_for_busy(port, False)
    return "ok=false send_not_confirmed -> /ask 502 after %.2fs with diagnostics (no timeout wait)" % elapsed


def test_custom_conversation_id(port: int) -> str:
    custom_id = "custom-conversation-abc123"
    ask = AskThread(
        port,
        {
            "text": "question for a custom conversation",
            "conversationId": custom_id,
            "timeoutSec": 10,
        },
        timeout=15.0,
    ).start()
    wait_for_busy(port, True)

    # A poll for the default target must not receive a custom-conversation request.
    status, data, _ = http(
        "GET",
        port,
        "/poll?conversationId=%s&wait=0" % TARGET_CONVERSATION_ID,
        timeout=5.0,
    )
    assert status == 204, "wrong conversation got %s %r" % (status, data)

    request = poll_for_request(port, custom_id, wait=5.0)
    assert request["conversationId"] == custom_id, request

    status_r, _, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": custom_id,
            "ok": True,
            "text": "custom reply",
        },
        timeout=5.0,
    )
    assert status_r == 200, status_r
    status_a, data_a = ask.join(10.0)
    assert status_a == 200 and data_a.get("text") == "custom reply", (status_a, data_a)
    return "request routed only to matching conversationId %s" % custom_id


def test_busy_409(port: int) -> str:
    ask1 = AskThread(
        port,
        {
            "text": "first request holds the only slot",
            "conversationId": TARGET_CONVERSATION_ID,
            "timeoutSec": 15,
        },
        timeout=20.0,
    ).start()
    wait_for_busy(port, True)
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)

    status, data, _ = http(
        "POST",
        port,
        "/ask",
        {"text": "second request while busy", "timeoutSec": 5},
        timeout=5.0,
    )
    assert status == 409, "expected 409, got %s %r" % (status, data)
    assert data.get("ok") is False and data.get("error") == "busy", data
    assert data.get("activeRequestId") == request["id"], data
    assert ask1.alive(), "first /ask was woken by the rejected second /ask"

    status_r, _, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "first reply",
        },
        timeout=5.0,
    )
    assert status_r == 200, status_r
    status_a, data_a = ask1.join(10.0)
    assert status_a == 200 and data_a.get("text") == "first reply", (status_a, data_a)
    wait_for_busy(port, False)
    return "second POST /ask -> 409 busy (activeRequestId=%s...); first completed" % request["id"][:8]


def test_timeout_504(port: int) -> str:
    started = time.monotonic()
    status, data, _ = http(
        "POST",
        port,
        "/ask",
        {"text": "this request will time out", "timeoutSec": 1},
        timeout=10.0,
    )
    elapsed = time.monotonic() - started
    assert status == 504, "expected 504, got %s %r" % (status, data)
    assert data.get("ok") is False and data.get("error") == "timeout", data
    assert data.get("timeoutSec") == 1, data
    assert data.get("requestId"), data
    assert 0.8 <= elapsed <= 4.0, "timeout took %.2fs" % elapsed

    status_p, data_p, _ = http(
        "GET",
        port,
        "/poll?conversationId=%s&wait=0" % TARGET_CONVERSATION_ID,
        timeout=5.0,
    )
    assert status_p == 204, "timed-out request still pending: %s %r" % (status_p, data_p)
    wait_for_busy(port, False)
    return "POST /ask timeoutSec=1 -> 504 timeout after %.2fs; slot released" % elapsed


def test_result_matching_errors(port: int) -> str:
    ask = AskThread(
        port,
        {"text": "result matching test", "timeoutSec": 10},
        timeout=15.0,
    ).start()
    health = wait_for_busy(port, True)
    request_id = health.get("requestId")
    assert isinstance(request_id, str) and request_id, health

    # Result before the extension has polled/delivered the request.
    status, data, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request_id,
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "too early",
        },
        timeout=5.0,
    )
    assert status == 409 and data.get("error") == "request_not_delivered", (status, data)

    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert request["id"] == request_id

    # Unknown requestId.
    status, data, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": "no-such-request-id",
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "x",
        },
        timeout=5.0,
    )
    assert status == 404 and data.get("error") == "no_matching_request", (status, data)

    # Wrong conversationId.
    status, data, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request_id,
            "conversationId": "some-other-conversation",
            "ok": True,
            "text": "x",
        },
        timeout=5.0,
    )
    assert status == 409 and data.get("error") == "conversation_mismatch", (status, data)

    _, health2, _ = http("GET", port, "/health")
    assert health2["busy"] is True and health2["requestState"] == "delivered", health2

    # Correct match finally completes the request.
    status, data, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request_id,
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "matched reply",
        },
        timeout=5.0,
    )
    assert status == 200 and data.get("ok") is True, (status, data)
    status_a, data_a = ask.join(10.0)
    assert status_a == 200 and data_a.get("text") == "matched reply", (status_a, data_a)
    wait_for_busy(port, False)

    # A duplicate result after completion must not match.
    status, data, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request_id,
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": True,
            "text": "duplicate reply",
        },
        timeout=5.0,
    )
    assert status in (404, 409), "duplicate result returned %s %r" % (status, data)
    return "early=409, bogus id=404, wrong conversation=409, correct=200, duplicate=%s" % status


def test_extension_error_502(port: int) -> str:
    ask = AskThread(
        port,
        {"text": "extension will report an error", "timeoutSec": 10},
        timeout=15.0,
    ).start()
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    status_r, data_r, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": TARGET_CONVERSATION_ID,
            "ok": False,
            "error": "composer_not_found: mock extension failure",
        },
        timeout=5.0,
    )
    assert status_r == 200 and data_r.get("ok") is True, (status_r, data_r)
    status_a, data_a = ask.join(10.0)
    assert status_a == 502, (status_a, data_a)
    assert data_a.get("ok") is False and data_a.get("error") == "extension_error", data_a
    assert "composer_not_found" in data_a.get("detail", ""), data_a
    wait_for_busy(port, False)
    return "POST /result ok=false -> /ask 502 extension_error detail=%r" % data_a["detail"]


def test_invalid_params_400(port: int) -> str:
    checks = []

    def expect(label, method, path, body=None, *, raw=False, want=400):
        status, data, _ = http(method, port, path, body, raw=raw, timeout=5.0)
        assert status == want, "%s: expected %s, got %s %r" % (label, want, status, data)
        if want >= 400:
            assert isinstance(data, dict) and data.get("ok") is False, (label, data)
        checks.append("%s=%s" % (label, status))

    expect("ask_invalid_json", "POST", "/ask", b"{not-json", raw=True)
    expect("ask_body_not_object", "POST", "/ask", [1, 2, 3])
    expect("ask_missing_text", "POST", "/ask", {})
    expect("ask_empty_text", "POST", "/ask", {"text": "   "})
    expect("ask_text_not_string", "POST", "/ask", {"text": 123})
    expect("ask_timeout_string", "POST", "/ask", {"text": "x", "timeoutSec": "5"})
    expect("ask_timeout_zero", "POST", "/ask", {"text": "x", "timeoutSec": 0})
    expect("ask_timeout_negative", "POST", "/ask", {"text": "x", "timeoutSec": -1})
    expect("ask_timeout_null", "POST", "/ask", {"text": "x", "timeoutSec": None})
    expect("ask_conversation_not_string", "POST", "/ask", {"text": "x", "conversationId": 123})
    expect("ask_conversation_empty", "POST", "/ask", {"text": "x", "conversationId": ""})
    expect("ask_diagnose_not_boolean", "POST", "/ask", {"text": "x", "diagnose": "yes"})
    expect("ask_probe_not_boolean", "POST", "/ask", {"text": "x", "probe": "yes"})
    expect("ask_probe_text_not_string", "POST", "/ask", {"probe": True, "text": 123})
    expect("ask_probe2_not_boolean", "POST", "/ask", {"text": "x", "probe2": "yes"})
    expect("ask_probe2_text_not_string", "POST", "/ask", {"probe2": True, "text": 123})
    expect("poll_missing_conversation", "GET", "/poll")
    expect("poll_empty_conversation", "GET", "/poll?conversationId=")
    expect("poll_wait_not_number", "GET", "/poll?conversationId=%s&wait=abc" % TARGET_CONVERSATION_ID)
    expect("poll_wait_negative", "GET", "/poll?conversationId=%s&wait=-1" % TARGET_CONVERSATION_ID)
    expect("poll_duplicate_conversation", "GET", "/poll?conversationId=a&conversationId=b")
    expect("result_invalid_json", "POST", "/result", b"{oops", raw=True)
    expect("result_missing_fields", "POST", "/result", {"requestId": "x"})
    expect("result_ok_not_boolean", "POST", "/result", {"requestId": "x", "conversationId": TARGET_CONVERSATION_ID, "ok": "true"})
    expect("result_text_not_string", "POST", "/result", {"requestId": "x", "conversationId": TARGET_CONVERSATION_ID, "ok": True, "text": 5})
    expect("result_diagnostics_not_object", "POST", "/result", {"requestId": "x", "conversationId": TARGET_CONVERSATION_ID, "ok": True, "diagnostics": []})
    expect("result_diagnostics_too_large", "POST", "/result", {"requestId": "x", "conversationId": TARGET_CONVERSATION_ID, "ok": True, "diagnostics": {"blob": "x" * 70000}}, want=413)
    expect("unknown_route", "GET", "/nope", want=404)
    expect("wrong_method_get_ask", "GET", "/ask", want=405)
    expect("wrong_method_post_health", "POST", "/health", {"x": 1}, want=405)

    wait_for_busy(port, False)
    return "%d invalid/unknown requests rejected (%s)" % (len(checks), ", ".join(checks))


def test_extension_static_invariants(_port: int) -> str:
    """Browser-less source invariants for the status badge and fast send failure.
    This cannot replace testing the real Edge tab; it only prevents regressions
    in the documented colors and send confirmation timeout.
    """
    content = (ROOT / "extension" / "content.js").read_text(encoding="utf-8")
    manifest = json.loads((ROOT / "extension" / "manifest.json").read_text(encoding="utf-8"))
    checks = []

    def require(label, condition):
        assert condition, "extension static check failed: " + label
        checks.append(label)

    require("MV3 manifest", manifest.get("manifest_version") == 3)
    require("manifest version 1.1.0", manifest.get("version") == "1.1.0")
    require("idle is neutral gray", 'idle: { label: "idle", color: "#d1d5db" }' in content)
    require("sending is orange", 'sending: { label: "sending", color: "#f59e0b" }' in content)
    require("waiting is blue", 'waiting: { label: "waiting reply", color: "#38bdf8" }' in content)
    require("disconnected is red", 'disconnected: { label: "disconnected", color: "#ef4444" }' in content)
    require("error is red", 'error: { label: "error", color: "#ef4444" }' in content)
    require("success is green", 'success: { label: "ok", color: "#22c55e" }' in content)
    require(
        "no green polling state",
        'polling: { label: "polling"' not in content and 'setStatus("polling"' not in content,
    )
    require("idle poll call uses neutral idle", 'setStatus("idle", "polling conversation " + conversationId)' in content)
    require("success only after complete reply", re.search(r'setStatus\(\s*"success"', content) is not None)
    require("failure shows explicit error text", 'text = "Bridge: error - " + shortDetail' in content)
    require("request failure is remembered red", 'setStatus("error", message, true)' in content)

    timeout_match = re.search(r"const SEND_CONFIRM_TIMEOUT_MS = (\d+);", content)
    assert timeout_match is not None, "SEND_CONFIRM_TIMEOUT_MS constant not found"
    timeout_ms = int(timeout_match.group(1))
    require("send confirmation timeout is 5-10s", 5000 <= timeout_ms <= 10000)
    require("fast failure code", 'err.code = "send_not_confirmed"' in content)
    require("fast failure carries diagnostics", "err.diagnostics = diagnostics;" in content)
    require("failure path posts result", "await postResult({" in content)

    # No-send DOM probe mode (1.0.2)
    require("probe flag read from request", "request.probe === true" in content)
    require("probe text constant", 'const PROBE_TEXT = "bridge probe";' in content)
    require("probe branch runs before send", "probeData = await runDomProbe(composer);" in content)
    require("probe restores composer", "restoreComposer(composer, originalText)" in content)
    require("probe clear helper", "function clearComposer(element)" in content)
    require("probe outerHTML cap", "function limitedOuterHtml(element, limit)" in content and "PROBE_HTML_LIMIT = 500" in content)
    require("probe collects nearby controls", "nearbyElements," in content and "[data-testid], [aria-label], [title]" in content)
    require("probe collects message article", 'selector: "article"' in content)
    require("probe collects conversation-turn", "selector: '[data-testid^=\"conversation-turn\"]'" in content)
    require("probe collects author role", 'selector: "[data-message-author-role]"' in content)
    require("probe collects class message", "selector: '[class*=\"message\" i]'" in content)
    require("probe collects class turn", "selector: '[class*=\"turn\" i]'" in content)
    require("probe collects proseMirror editors", 'probeQueryAll(".ProseMirror", document)' in content)
    require("probe reports hit composer", "hitComposerIndex" in content)
    require("probe warns on restore mismatch", "composer_restore_unconfirmed" in content)
    require("probe result includes diagnostics", "probe: probeData" in content)
    require("probe returns to neutral idle", 'setStatus(\n          "idle",\n          "DOM probe complete (no send); polling "' in content)

    probe_match = re.search(r"if \(probe\) \{(.*?)\n    // If the page is still generating", content, re.S)
    assert probe_match is not None, "probe branch not found in handleRequest"
    probe_branch = probe_match.group(1)
    require(
        "probe branch never calls send/reply helpers",
        re.search(r"await\s+triggerSend|await\s+waitForAssistantReply|pressEnter\(|requestFormSubmit\(|waitForEnabledSendButton\(", probe_branch) is None,
    )
    require("probe branch never green-successes", 'setStatus("success"' not in probe_branch)
    require("probe branch posts ok:true", re.search(r"ok: true", probe_branch) is not None and "postResult({" in probe_branch)

    # 1.0.3: real composer selection + writing-block exclusion + probe2
    require("probe2 flag read from request", "request.probe2 === true" in content)
    require("composer prefers data-composer-markdown", '"div.ProseMirror[data-composer-markdown]"' in content)
    require("composer accepts 询问 ChatGPT aria-label", '[aria-label="询问 ChatGPT"]' in content)
    require("writing-block exclusion helper", "function isWritingBlockNode(node)" in content)
    require(
        "composer resolution rejects writing blocks",
        "if (isWritingBlockNode(candidate)) return null;" in content
        and "if (isWritingBlockNode(element)) return false;" in content,
    )
    require("findComposer ranks multiple editors", "function findComposer()" in content and "composerPreferenceScore" in content)
    require("writing-block selector constant", '[data-testid="chatgpt-writing-block"]' in content and '.writing-block-editor' in content)
    require("writing-block probe finds message blocks", "function writingBlockNodes()" in content)
    require("thread probe carries role labels", "probe2RoleLabels" in content and "roleSelectorCounts" in content)
    require("thread probe summarizes block ancestors", "ancestors," in content and "containsWritingBlocks" in content)
    require("thread probe included in probe1", "data.thread = collectThreadProbe(findComposer() || composer);" in content)
    require("probe2 branch read-only flag", "if (probe2 && !probe)" in content)
    require("probe2 empty text allowed", "if (!probe && !probe2 && !text.trim())" in content)
    require("probe2 empty branch comes before composer wait", content.index("if (probe2 && !probe)") < content.index('phase = "composer";'))

    # 1.0.4: message reader for the 2026-12 [data-content-search-unit-key] DOM
    require(
        "new message unit selector is the inner content-search unit only",
        'const NEW_MESSAGE_UNIT_SELECTOR = "[data-content-search-unit-key]";' in content,
    )
    require(
        "new message role read from key suffix",
        "const NEW_MESSAGE_ROLE_SUFFIX_RE = /:(user|assistant)\\s*$/i;" in content
        and "newMessageRole(node)" in content,
    )
    require(
        "new user message body selector",
        '"[data-user-message-bubble] .whitespace-pre-wrap"' in content
        and '"[data-user-message-bubble]"' in content,
    )
    require(
        "new assistant message body selector",
        '\'[data-markdown-text-style="assistant-message"]\'' in content
        and '"[data-markdown-text-style]"' in content,
    )
    require("new message reader function", "function getNewMessageUnits()" in content)
    require(
        "legacy selectors kept as fallback",
        "function legacyMessageUnits()" in content and "class*=\"message\"" not in content.split("function legacyMessageUnits()", 1)[1].split("}", 1)[0],
    )
    require(
        "baseline captures prompt and message keys",
        "baseline = capturePageBaseline(composer, text);" in content
        and "promptText: prompt," in content
        and "assistantKeys: assistants.map((unit) => unit.key).filter(Boolean)," in content,
    )
    require(
        "send evidence compares new user keys and prompt",
        "userKeyChanged" in content and "lastUserMatchesPrompt" in content,
    )
    require(
        "reply reader follows the new user and combines assistant units",
        "const context = newReplyContext(baseline);" in content
        and "context.userIsNew && context.after.length > 0" in content
        and '.join("\\n\\n")' in content,
    )
    require(
        "reply completion uses new turn attributes",
        "function isAssistantReplyFinal(unit)" in content
        and "[data-final-response]" in content
        and 'data-talvt-turn-state' in content,
    )
    require(
        "unverified pre-send guard removed",
        "message_reader_unverified" not in content
        and "getAssistantNodes().length === 0" not in content,
    )
    require(
        "message reader state exposed in diagnostics",
        "function messageReaderSummary()" in content and "messageReader: messageReaderSummary()," in content,
    )

    probe2_match = re.search(r"if \(probe2 && !probe\) \{(.*?)\n    phase = \"composer\";", content, re.S)
    assert probe2_match is not None, "probe2 branch not found before composer wait"
    probe2_branch = probe2_match.group(1)
    require("probe2 branch never touches composer", "fillComposer(" not in probe2_branch and "clearComposer(" not in probe2_branch and "restoreComposer(" not in probe2_branch)
    require(
        "probe2 branch never calls send/reply helpers",
        re.search(r"triggerSend|waitForAssistantReply|pressEnter\(|requestFormSubmit\(|waitForEnabledSendButton\(", probe2_branch) is None,
    )
    require("probe2 branch posts ok:true", re.search(r"ok:\s*true", probe2_branch) is not None and "postResult({" in probe2_branch)
    require("probe2 branch never green-successes", 'setStatus("success"' not in probe2_branch)
    require("probe2 returns to neutral idle", 'setStatus(\n          "idle",\n          "DOM probe2 complete (read-only); polling "' in content)
    return "%d content.js static invariants (badge colors + %dms send confirmation + no-send DOM probe + read-only probe2); no browser" % (
        len(checks),
        timeout_ms,
    )


def test_current_wildcard(port: int) -> str:
    """A "current" request is delivered to whichever tab polls, including a
    tab that reports a concrete /c/<id>, and its result is accepted under
    "current". This is the default follow-the-open-tab mode."""
    ask = AskThread(
        port,
        {"text": "wildcard question", "conversationId": "current", "timeoutSec": 10},
        timeout=15.0,
    ).start()
    wait_for_busy(port, True)
    request = poll_for_request(port, TARGET_CONVERSATION_ID, wait=5.0)
    assert request["conversationId"] == "current", request
    status_r, _, _ = http(
        "POST",
        port,
        "/result",
        {
            "requestId": request["id"],
            "conversationId": "current",
            "ok": True,
            "text": "wildcard reply",
        },
        timeout=5.0,
    )
    assert status_r == 200, status_r
    status_a, data_a = ask.join(10.0)
    assert status_a == 200 and data_a.get("text") == "wildcard reply", (status_a, data_a)
    wait_for_busy(port, False)
    return "conversationId=current is delivered to a polling /c/<id> tab"


def test_config_file_defaults() -> str:
    """config.json supplies port + conversationId when env/CLI are absent."""
    port = free_port()
    config_id = "config-file-conversation-xyz"
    with tempfile.TemporaryDirectory(prefix="bridge-config-") as tmp:
        config_path = os.path.join(tmp, "config.json")
        with open(config_path, "w", encoding="utf-8") as handle:
            json.dump({"port": port, "conversationId": config_id}, handle)
        relay = RelayProcess(
            port,
            use_cli=False,
            env_extra={"CHATGPT_BRIDGE_CONFIG": config_path},
        )
        try:
            relay.start()
            status, data, _ = http("GET", port, "/health", timeout=5.0)
            assert status == 200 and data.get("ok") is True, (status, data)
            assert data.get("defaultConversationId") == config_id, data
            return "config.json port=%d, conversationId=%s" % (port, config_id)
        finally:
            relay.stop()


def test_port_env_override() -> str:
    port = free_port()
    relay = RelayProcess(port, use_cli=False, env_extra={"CHATGPT_BRIDGE_PORT": str(port)})
    try:
        relay.start()
        status, data, _ = http("GET", port, "/health", timeout=5.0)
        assert status == 200 and data.get("ok") is True, (status, data)
        return "CHATGPT_BRIDGE_PORT=%d (no --port) -> relay ready, /health 200" % port
    finally:
        relay.stop()


def main() -> int:
    port = free_port()
    relay = RelayProcess(
        port,
        use_cli=True,
        env_extra={"CHATGPT_CONVERSATION_ID": TARGET_CONVERSATION_ID},
    )
    results: list[tuple[str, bool]] = []
    startup_error = None

    tests = [
        ("health_initial", test_health_initial),
        ("poll_timeout_204", test_poll_timeout_204),
        ("success_flow", test_success_flow),
        ("diagnostics_roundtrip", test_diagnostics_roundtrip),
        ("probe_roundtrip", test_probe_roundtrip),
        ("probe2_roundtrip", test_probe2_roundtrip),
        ("custom_conversation_id", test_custom_conversation_id),
        ("busy_409", test_busy_409),
        ("timeout_504", test_timeout_504),
        ("result_matching_errors", test_result_matching_errors),
        ("extension_error_502", test_extension_error_502),
        ("send_not_confirmed_fast", test_send_not_confirmed_fast_failure),
        ("invalid_params_400", test_invalid_params_400),
        ("extension_static", test_extension_static_invariants),
        ("current_wildcard", test_current_wildcard),
        ("config_file_defaults", lambda _port: test_config_file_defaults()),
        ("port_env_override", lambda _port: test_port_env_override()),
    ]

    print("AskGPT relay self-test (mock extension, no browser)")
    print("Python %s, relay=%s" % (sys.version.split()[0], RELAY))
    print("Temporary relay port: %d (closed at the end)" % port)
    print("-" * 72)
    try:
        relay.start()
        for name, func in tests:
            started = time.monotonic()
            try:
                detail = func(port)
            except Exception as exc:
                elapsed = time.monotonic() - started
                print("[FAIL] %-24s %s: %s (%.2fs)" % (name, type(exc).__name__, exc, elapsed))
                traceback.print_exc()
                results.append((name, False))
            else:
                elapsed = time.monotonic() - started
                print("[PASS] %-24s %s (%.2fs)" % (name, detail, elapsed))
                results.append((name, True))
    except Exception as exc:
        startup_error = exc
        print("[ERROR] relay startup/setup failed: %s" % exc)
        traceback.print_exc()
    finally:
        relay.stop()

    passed = sum(1 for _name, ok in results if ok)
    failed = len(results) - passed
    print("-" * 72)
    if startup_error is not None:
        print("RESULT: ERROR - %s" % startup_error)
    print("SUMMARY: %d passed, %d failed, %d total" % (passed, failed, len(results)))
    if failed or startup_error is not None:
        print("--- relay log ---")
        print(relay.log_text)
        return 1
    print("Relay process stopped; no background relay left running by this test.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
