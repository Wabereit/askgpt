import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

function exercise(url) {
  const calls = [
    ["load", { sessionId: "legacy", cwd: "." }],
    ["new", { cwd: "." }],
    ["new", { cwd: "./" }],
    ["list", {}],
    ["new", { cwd: ".." }],
  ];
  const input = calls.map(([method, params], id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "session/" + method, params })
  ).join("\n") + "\n";
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./acp-server.mjs", import.meta.url))], {
    input, encoding: "utf8", env: { ...process.env, CHATGPT_RELAY_URL: url },
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split("\n").map(line => JSON.parse(line).result);
  const id = replies[1].sessionId;
  assert.ok(id);
  assert.equal(replies[2].sessionId, id);
  assert.deepEqual(replies[3].sessions.map(s => s.sessionId), [id]);
  assert.notEqual(replies[4].sessionId, id);
  return id;
}

test("reuse sessions across restarts and isolate projects and relays", () => {
  const id = exercise("http://localhost:8765");
  assert.equal(exercise("http://localhost:8765/"), id);
  assert.notEqual(exercise("http://localhost:8766"), id);
});
