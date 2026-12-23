// Registers/refreshes the ChatGPT web bridge as an Agents Anywhere Connector
// custom agent (ACP) on the desktop-owned connector runtime.
//
// This is OPTIONAL. It requires Agents Anywhere Connector and Node.js.
// Usage: node register.mjs [add|list|remove]
// Environment:
//   DSH_HOME            default %USERPROFILE%\.dsh
//   CHATGPT_RELAY_URL   default http://127.0.0.1:8765
//   AA_LOCAL_ADMIN_JSON override the Connector local-admin.json path
//   MESHCALL_PATH       override the meshcall entry point
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const AGENT_ID = "chatgpt-web";
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const RELAY_URL = (process.env.CHATGPT_RELAY_URL || "http://127.0.0.1:8765").replace(/\/+$/, "");
const ADAPTER = path.join(DSH_HOME, "connectors", "chatgpt", "acp-server.mjs");
const HOME = os.homedir();

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function fail(message) {
  console.error("ERROR: " + message);
  process.exit(2);
}

const meshcallPath = process.env.MESHCALL_PATH || firstExisting([
  path.join(HOME, ".dsh", "profiles", "desktop", "node_modules", "meshcall", "dist", "src", "index.js"),
  path.join(DSH_HOME, "profiles", "desktop", "node_modules", "meshcall", "dist", "src", "index.js"),
  path.join(DSH_HOME, "profiles", "node_modules", "meshcall", "dist", "src", "index.js"),
]);
if (!meshcallPath) {
  fail(
    "找不到 meshcall（DSH Desktop 自带）。请确认已安装 DSH Desktop，或设置 MESHCALL_PATH 指向 meshcall/dist/src/index.js。"
  );
}
if (!fs.existsSync(ADAPTER)) {
  fail("找不到适配器 " + ADAPTER + "。请先运行安装脚本，或设置 DSH_HOME 指向 DSH 数据目录。");
}

const discoveryPath = process.env.AA_LOCAL_ADMIN_JSON || path.join(
  HOME,
  ".agents-anywhere",
  "connector-v3",
  "local-admin.json"
);
if (!fs.existsSync(discoveryPath)) {
  fail(
    "未找到 Agents Anywhere Connector 的本地管理文件 " + discoveryPath +
      "。这只影响可选的 connector 子代理；不影响 DSH 的 chatgpt_ask/chatgpt_bridge_status。"
  );
}

let discovery;
try {
  discovery = JSON.parse(fs.readFileSync(discoveryPath, "utf8"));
} catch (err) {
  fail("无法读取 " + discoveryPath + ": " + (err && err.message ? err.message : err));
}
if (!discovery.router_url || !discovery.admin_token) {
  fail("本地管理文件缺少 router_url/admin_token；请确认 Agents Anywhere Connector 正在运行。");
}

let Mesh;
let Router;
try {
  ({ Mesh, Router } = await import(pathToFileURL(meshcallPath).href));
} catch (err) {
  fail("加载 meshcall 失败: " + (err && err.message ? err.message : err));
}

const mode = process.argv[2] || "add";
if (!["add", "list", "remove"].includes(mode)) {
  fail("用法: node register.mjs [add|list|remove]");
}

let mesh;
try {
  mesh = await Mesh.connect(new Router(discovery.router_url), { token: discovery.admin_token, retry: false });
  const tunnel = await mesh.unary("aa.v3.LocalAdmin", "open_local_tunnel", {
    scopes: ["aa.v3.Agents"],
    ttl_seconds: 300,
    principal: "chatgpt-connector-setup",
  }, { timeoutMs: 15000 });
  if (!tunnel?.device_id) throw new Error("open_local_tunnel returned no device_id: " + JSON.stringify(tunnel));
  const deviceId = tunnel.device_id;
  const listOpts = { instance: deviceId, timeoutMs: 30000 };

  const brief = (a) => ({
    agentId: a.agentId ?? a.agent_id,
    name: a.name,
    kind: a.kind,
    protocol: a.protocol ?? a.protocol_version,
    installed: a.installed,
    enabled: a.enabled,
    status: a.status,
    version: a.version,
    lastError: a.lastError ?? a.last_error,
  });

  const before = await mesh.unary("aa.v3.Agents", "list", {}, listOpts);
  console.log("BEFORE:", JSON.stringify((before.agents || []).map(brief)));

  if (mode === "add") {
    const exists = (before.agents || []).some((a) => (a.agentId ?? a.agent_id) === AGENT_ID);
    if (!exists) {
      const info = await mesh.unary("aa.v3.Agents", "add_custom", {
        agent_id: AGENT_ID,
        name: "ChatGPT Web",
        protocol: "acp",
        command: process.execPath,
        args: [ADAPTER],
        env: {
          CHATGPT_RELAY_URL: RELAY_URL,
          CHATGPT_ASK_TIMEOUT_SEC: "280",
        },
        enabled: true,
      }, { instance: deviceId, timeoutMs: 60000 });
      console.log("ADD_RESULT:", JSON.stringify(brief(info)));
    } else {
      console.log("ALREADY_EXISTS:", AGENT_ID);
      console.log("提示: 若之前注册过旧路径，请先运行 node register.mjs remove 再 add。");
    }
    await mesh.unary("aa.v3.Agents", "refresh_scan", {}, listOpts);
    for (let i = 0; i < 12; i++) {
      const after = await mesh.unary("aa.v3.Agents", "list", {}, listOpts);
      const mine = (after.agents || []).find((a) => (a.agentId ?? a.agent_id) === AGENT_ID);
      console.log(`LIST[${i}]:`, JSON.stringify(mine ? brief(mine) : null));
      if (mine && (mine.status === "running" || mine.status === "error")) break;
      await new Promise((r) => setTimeout(r, 700));
    }
  } else if (mode === "remove") {
    const exists = (before.agents || []).some((a) => (a.agentId ?? a.agent_id) === AGENT_ID);
    if (exists) {
      await mesh.unary("aa.v3.Agents", "remove_custom", { agent_id: AGENT_ID }, { instance: deviceId, timeoutMs: 30000 });
      console.log("REMOVED:", AGENT_ID);
    } else {
      console.log("NOT_REGISTERED:", AGENT_ID);
    }
    await mesh.unary("aa.v3.Agents", "refresh_scan", {}, listOpts);
    const after = await mesh.unary("aa.v3.Agents", "list", {}, listOpts);
    console.log("AFTER:", JSON.stringify((after.agents || []).map(brief)));
  } else {
    await mesh.unary("aa.v3.Agents", "refresh_scan", {}, listOpts);
    const after = await mesh.unary("aa.v3.Agents", "list", {}, listOpts);
    console.log("AFTER:", JSON.stringify((after.agents || []).map(brief)));
  }
} catch (err) {
  console.error("ERROR: " + (err && err.stack ? err.stack : err));
  process.exit(1);
} finally {
  try { await mesh?.close?.(); } catch {}
}
process.exit(0);
