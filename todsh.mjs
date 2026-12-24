import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const records = path.join(dir, "todsh-history");
const listing = process.argv[2] === "tolist";
const targetFile = path.join(dir, "todsh.target");

function showList(sessions = []) {
  const label = id => {
    const title = sessions.find(s => s.id === id)?.title;
    return title ? title + " (" + id + ")" : id;
  };
  const target = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf8").trim() : "";
  console.log("当前默认 DSH 目标  " + (target ? label(target) : "未配置"));
  const rows = [];
  for (const file of fs.existsSync(records) ? fs.readdirSync(records) : []) {
    if (!file.endsWith(".json")) continue;
    try {
      const row = JSON.parse(fs.readFileSync(path.join(records, file), "utf8"));
      rows.push(row);
    } catch { console.warn("跳过无法读取的记录", file); }
  }
  if (!rows.length) console.log("暂无带网页来源的成功转发记录。");
  for (const row of rows.sort((a,b) => b.time.localeCompare(a.time))) {
    console.log("https://chatgpt.com/c/" + row.id + " → " + label(row.target) +
      "  最近转发 " + new Date(row.time).toLocaleString("zh-CN"));
  }
}

function recordDelivery(text, target) {
  const id = /^\[ChatGPT\] https:\/\/chatgpt\.com\/c\/([A-Za-z0-9_-]{1,128})\n/.exec(text)?.[1];
  if (!id) return;
  fs.mkdirSync(records, { recursive: true });
  const file = path.join(records, id + "." + target.slice(12) + ".json");
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify({id, target, time: new Date().toISOString()}));
  fs.renameSync(temp, file);
}

async function main() {
const home = os.homedir();
const root = process.env.DSH_HOME || path.join(home, ".dsh");
const modulePath = process.env.MESHCALL_PATH || path.join(root, "profiles/desktop/node_modules/meshcall/dist/src/index.js");
const { Mesh, Router } = await import(pathToFileURL(modulePath).href);
const discovery = JSON.parse(fs.readFileSync(process.env.AA_LOCAL_ADMIN_JSON ||
  path.join(home, ".agents-anywhere/connector-v3/local-admin.json"), "utf8"));
const service = "aap.v1.Sessions";
const mesh = await Mesh.connect(new Router(discovery.router_url), { token: discovery.admin_token, retry: false });
try {
  const tunnel = await mesh.unary("aa.v3.LocalAdmin", "open_local_tunnel",
    { scopes: [service], ttl_seconds: 60, principal: "askgpt-todsh" }, { timeoutMs: 5000 });
  const opts = { instance: tunnel.device_id, timeoutMs: 10000 };
  if (listing) {
    const result = await mesh.unary(service, "get_sessions", { agent_id: "dsh" }, opts);
    showList(result.sessions);
    return;
  }
  const { session_id, text, client_msg_id } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!/^dsh:session-[a-f0-9-]{36}$/i.test(session_id)) throw Error("Invalid DSH target");
  if (process.argv.includes("--check")) {
    const result = await mesh.unary(service, "get_sessions", { agent_id: "dsh" }, opts);
    console.log(Object.keys(result), JSON.stringify(result).includes(session_id));
  } else {
    await mesh.unary(service, "send", {
      session_id, client_msg_id, parts: [{ type: "text", text }], delivery: "auto"
    }, opts);
    // A local history failure must never cause a second delivery.
    try { recordDelivery(text, session_id); } catch (err) { console.warn(err.message); }
  }
} finally {
  await mesh.close();
}

}
try { await main(); } catch (err) {
  if (!listing) throw err;
  console.warn("无法获取实时会话标题，显示本地记录。");
  showList();
}
