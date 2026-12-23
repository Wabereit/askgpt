// Protocol smoke test for acp-server.mjs using a local mock relay.
// No browser, no ChatGPT account, and no network access are required.
// Usage: node smoke-test.mjs
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const adapter = process.env.CHATGPT_ACP_ADAPTER || path.join(HERE, "acp-server.mjs");
const lastAsk = [];

const server = http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/ask") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = null;
  try { body = JSON.parse(raw); } catch {}
  lastAsk.push(body);
  if (body && typeof body.text === "string" && body.text.includes("FAIL")) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "extension_error", detail: "mock failure" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, text: "MOCK-REPLY:" + (body?.text ?? "") }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const child = spawn(process.execPath, [adapter], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: {
    ...process.env,
    CHATGPT_RELAY_URL: `http://127.0.0.1:${port}`,
    CHATGPT_ASK_TIMEOUT_SEC: "30",
  },
});
let stderr = "";
child.stderr.on("data", (d) => { stderr += d; });

const pending = new Map();
const updates = [];
let nextId = 1;
const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else p.resolve(msg.result);
  } else if (msg.method === "session/update") {
    updates.push(msg.params);
  }
});
function request(method, params, timeoutMs = 15000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function assert(condition, message) {
  if (!condition) throw new Error("assertion failed: " + message);
}

let exitCode = 0;
try {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "smoke-test", version: "0.1.0" },
    capabilities: {},
  });
  assert(init.agentInfo && init.agentInfo.name === "chatgpt-web", "agentInfo.name");
  console.log("[PASS] initialize:", JSON.stringify({ protocolVersion: init.protocolVersion, agent: init.agentInfo.name }));

  const session = await request("session/new", { cwd: process.cwd(), mcpServers: [] });
  assert(typeof session.sessionId === "string" && session.sessionId.startsWith("chatgpt-"), "sessionId");
  console.log("[PASS] session/new:", session.sessionId);

  const answerText = "hello from smoke test";
  const result = await request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: answerText }],
  });
  assert(result.stopReason === "end_turn", "stopReason end_turn");
  await new Promise((r) => setTimeout(r, 50));
  const chunks = updates.filter((u) => u.update?.sessionUpdate === "agent_message_chunk");
  const fullText = chunks.map((u) => u.update.content?.text || "").join("");
  assert(fullText === "MOCK-REPLY:" + answerText, "streamed answer text: " + fullText);
  assert(lastAsk.length === 1 && lastAsk[0].text === answerText, "relay received prompt text");
  assert(typeof lastAsk[0].timeoutSec === "number" && lastAsk[0].timeoutSec === 30, "relay received timeoutSec");
  console.log("[PASS] session/prompt: streamed", JSON.stringify(fullText), "stopReason=end_turn");

  let relayError = null;
  try {
    await request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "FAIL please" }],
    });
  } catch (err) {
    relayError = err;
  }
  assert(relayError && /extension_error/.test(relayError.message), "relay error surfaced: " + (relayError?.message || "none"));
  console.log("[PASS] relay 502 surfaces JSON-RPC error:", relayError.message);
  console.log("SMOKE TEST PASSED (mock relay, no browser, no ChatGPT account)");
} catch (err) {
  exitCode = 1;
  console.error("SMOKE TEST FAILED:", err && err.message ? err.message : err);
  if (stderr) console.error("--- adapter stderr ---\n" + stderr);
} finally {
  try { child.stdin.end(); } catch {}
  try { child.kill(); } catch {}
  server.close();
}
process.exitCode = exitCode;
setTimeout(() => process.exit(exitCode), 300);
