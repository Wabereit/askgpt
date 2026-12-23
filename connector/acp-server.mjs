#!/usr/bin/env node
// Minimal ACP (v1) agent adapter that exposes the local AskGPT
// bridge relay (relay.py, normally in %USERPROFILE%\.dsh\chatgpt-commander-bridge)
// to Agents Anywhere Connector as a "custom agent". One session/prompt = one
// POST /ask {text, timeoutSec} to http://127.0.0.1:8765/ask.
//
// Wire format: newline-delimited JSON-RPC 2.0 on stdin/stdout (the connector's
// StdioJsonRpcConnection framing). Nothing is written to stdout except JSON-RPC.
//
// Environment overrides:
//   CHATGPT_RELAY_URL        default http://127.0.0.1:8765
//   CHATGPT_ASK_TIMEOUT_SEC  default 280 (relay clamps 1..900)
import readline from "node:readline";
import { createHash } from "node:crypto";
import path from "node:path";

// /ask uses one default web conversation per relay. Keep projects isolated.
function bridgeSessionId(cwd) {
  const root = path.resolve(typeof cwd === "string" && cwd ? cwd : process.cwd());
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const scope = JSON.stringify([RELAY_URL, key]);
  return "chatgpt-" + createHash("sha256").update(scope).digest("hex").slice(0, 32);
}

const RELAY_URL = (process.env.CHATGPT_RELAY_URL || "http://127.0.0.1:8765").replace(/\/+$/, "");
const rawTimeout = Number(process.env.CHATGPT_ASK_TIMEOUT_SEC || "280");
const ASK_TIMEOUT_SEC = Math.min(900, Math.max(1, Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : 280));
const AGENT_INFO = { name: "chatgpt-web", title: "ChatGPT (local web bridge)", version: "0.1.0" };

/** @type {Map<string, {sessionId: string, cwd: string, tail: Promise<void>, abort: AbortController | null, cancelled: boolean}>} */
const sessions = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}
function log(...args) {
  try {
    process.stderr.write(`[chatgpt-acp] ${args.join(" ")}\n`);
  } catch {
    /* stderr closed */
  }
}

function getSession(sessionId, cwd) {
  let s = sessions.get(sessionId);
  if (!s) {
    s = {
      sessionId,
      cwd: typeof cwd === "string" && cwd ? cwd : process.cwd(),
      tail: Promise.resolve(),
      abort: null,
      cancelled: false,
    };
    sessions.set(sessionId, s);
  }
  return s;
}

function blocksToText(prompt) {
  if (!Array.isArray(prompt)) return "";
  const parts = [];
  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "resource" && block.resource && typeof block.resource.text === "string") {
      // Embedded text resource: pass the text itself.
      parts.push(block.resource.text);
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      parts.push(block.uri);
    } else if (block.type === "image") {
      parts.push("[image omitted: ChatGPT web bridge is text-only]");
    } else if (block.type === "audio") {
      parts.push("[audio omitted: ChatGPT web bridge is text-only]");
    }
  }
  return parts.join("\n");
}

async function callRelay(text, signal) {
  const res = await fetch(`${RELAY_URL}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, timeoutSec: ASK_TIMEOUT_SEC }),
    signal,
  });
  const raw = await res.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.ok !== true) {
    const code = data && typeof data.error === "string" ? data.error : `http_${res.status}`;
    const detail = data && typeof data.detail === "string" && data.detail ? `: ${data.detail}` : "";
    throw new Error(`ChatGPT relay /ask failed (${code}, HTTP ${res.status})${detail}`);
  }
  return typeof data.text === "string" ? data.text : "";
}

function handlePrompt(id, params) {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
  if (!sessionId) {
    replyError(id, -32602, "sessionId is required");
    return;
  }
  const text = blocksToText(params?.prompt);
  if (!text.trim()) {
    replyError(id, -32602, "prompt contains no text");
    return;
  }
  const s = getSession(sessionId);
  s.tail = s.tail
    .then(async () => {
      if (s.cancelled) {
        s.cancelled = false;
        reply(id, { stopReason: "cancelled" });
        return;
      }
      const ac = new AbortController();
      s.abort = ac;
      const timer = setTimeout(() => ac.abort(), (ASK_TIMEOUT_SEC + 15) * 1000);
      const started = Date.now();
      try {
        const answer = await callRelay(text, ac.signal);
        if (ac.signal.aborted) {
          reply(id, { stopReason: "cancelled" });
          return;
        }
        log(`prompt answered in ${Date.now() - started}ms (${answer.length} chars)`);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: answer },
            },
          },
        });
        reply(id, { stopReason: "end_turn" });
      } catch (err) {
        if (ac.signal.aborted) {
          reply(id, { stopReason: "cancelled" });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          log(`prompt failed: ${message}`);
          replyError(id, -32000, message);
        }
      } finally {
        clearTimeout(timer);
        if (s.abort === ac) s.abort = null;
      }
    })
    .catch((err) => {
      replyError(id, -32000, String(err?.message || err));
    });
}

function handleNotification(method, params) {
  if (method === "session/cancel") {
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
    const s = sessionId ? sessions.get(sessionId) : null;
    if (s) {
      if (s.abort) s.abort.abort();
      s.cancelled = true;
    }
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentInfo: AGENT_INFO,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { list: {} },
        },
        authMethods: [],
      });
      return;
    case "authenticate":
      reply(id, {});
      return;
    case "session/new": {
      const sessionId = bridgeSessionId(params?.cwd);
      getSession(sessionId, params?.cwd);
      log(`session/new -> ${sessionId}`);
      reply(id, { sessionId });
      return;
    }
    case "session/list": {
      reply(id, {
        sessions: [...sessions.values()].filter(s => s.sessionId === bridgeSessionId(s.cwd)).map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: "ChatGPT web bridge",
          updatedAt: new Date().toISOString(),
        })),
      });
      return;
    }
    case "session/load": {
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (!sessionId) {
        replyError(id, -32602, "sessionId is required");
        return;
      }
      getSession(sessionId, params?.cwd);
      log(`session/load -> ${sessionId}`);
      reply(id, {});
      return;
    }
    case "session/prompt": {
      handlePrompt(id, params);
      return;
    }
    default:
      replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  if (typeof msg.method !== "string") return;
  if (msg.id !== undefined && msg.id !== null) {
    void handleRequest(msg).catch((err) => {
      replyError(msg.id, -32603, String(err?.message || err));
    });
  } else {
    handleNotification(msg.method, msg.params);
  }
});
rl.on("close", () => process.exit(0));
log(`started (relay=${RELAY_URL}, timeoutSec=${ASK_TIMEOUT_SEC})`);
