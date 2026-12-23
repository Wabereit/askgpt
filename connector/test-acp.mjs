// Minimal ACP client test for the ChatGPT bridge adapter.
// Usage: node test-acp.mjs [promptText]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const promptText = process.argv[2] || "Reply with exactly: PONG";
const adapter = process.env.CHATGPT_ACP_ADAPTER || path.join(path.dirname(fileURLToPath(import.meta.url)), "acp-server.mjs");
if (!fs.existsSync(adapter)) {
  console.error("adapter not found: " + adapter);
  process.exit(2);
}
const child = spawn(process.execPath, [adapter], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
child.stderr.on("data", (d) => process.stderr.write("[adapter-stderr] " + d));

const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
const notifications = [];
let nextId = 1;
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { console.log("NON-JSON:", line); return; }
  console.log("RECV:", JSON.stringify(msg).slice(0, 600));
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result);
  } else if (msg.method) notifications.push(msg);
});
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms));
try {
  const init = await request("initialize", {
    protocolVersion: 2,
    info: { name: "test-client", version: "0.1.0" },
    clientInfo: { name: "test-client", version: "0.1.0" },
    capabilities: { auth: { terminal: {} }, elicitation: { form: {}, url: {} } },
    clientCapabilities: { auth: { terminal: true }, elicitation: { form: {}, url: {} } },
  });
  console.log("INIT protocolVersion:", init.protocolVersion, "caps:", JSON.stringify(init.agentCapabilities));
  const s = await request("session/new", { cwd: process.cwd(), mcpServers: [] });
  console.log("SESSION:", s.sessionId);
  try {
    const res = await Promise.race([request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: promptText }] }), timeout(60000)]);
    console.log("PROMPT RESULT:", JSON.stringify(res));
    const updates = notifications.filter((n) => n.method === "session/update");
    const answer = updates.map((u) => u.params?.update?.content?.text || "").join("");
    console.log("ANSWER:", JSON.stringify(answer));
  } catch (e) {
    console.log("PROMPT ERROR:", e.message);
  }
} catch (e) {
  console.log("TEST FAILED:", e.message);
} finally {
  child.stdin.end();
  setTimeout(() => child.kill(), 500);
}
