import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const records = path.join(dir, "todsh-history");
const mode = process.argv[2];
const listing = mode === "tolist" || mode === "toshow";
const targetFile = path.join(dir, "todsh.target");

function showList(sessions = null) {
  const target = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf8").trim() : "";
  const web = process.argv[3] === "--web";
  const current = web ? (process.argv[4] || "") : (process.argv[3] || process.env.DSH_SESSION_ID || "");
  const active = current.startsWith("session-") ? "dsh:" + current : current;
  const names = new Map((sessions || []).filter(s => s.id.startsWith("dsh:"))
    .map(s => [s.id, (s.title || "未命名").replace(/\s+/g, " ")]));
  const rows = [];
  for (const file of fs.existsSync(records) ? fs.readdirSync(records) : []) {
    if (!file.endsWith(".json")) continue;
    try {
      const row = JSON.parse(fs.readFileSync(path.join(records, file), "utf8"));
      if (/^[\w-]{1,128}$/.test(row.id) && /^dsh:[\w-]+$/.test(row.target) && Date.parse(row.time))
        rows.push(row);
    } catch { console.warn("跳过无法读取的记录", file); }
  }
  rows.sort((a,b) => b.time.localeCompare(a.time));
  const all = mode === "tolist";
  const visible = rows.filter(r => all || (web ? r.id === current : r.target === active));
  const result = visible.map(r => [r.id, r.target, new Date(r.time).toLocaleString("zh-CN")]);
  if (all) {
    const seen = new Set(rows.map(r => r.target));
    for (const id of new Set([...names.keys(), target])) {
      if (id && !seen.has(id)) result.push(["", id, "无转发记录"]);
    }
  } else if (web && (!visible.length || (target && !visible.some(r => r.target === target)))) {
    result.push([current, target, "无转发记录"]);
  } else if (!web && !visible.length && active.startsWith("dsh:")) {
    result.push(["", active, "无转发记录"]);
  }
  const output = result.map(([gpt, dsh, status]) => ({
    gpt, dsh, title: names.get(dsh) || (dsh ? "未获取标题" : "未配置"),
    status, defaultTarget: !!target && dsh === target
  }));
  const warning = !all && !web && !active.startsWith("dsh:") ? "无法识别当前 DSH 会话，请提供当前会话 ID。" :
    !sessions ? "连接器离线，只显示本地记录。" : "";
  if (web) return console.log(JSON.stringify({ rows: output, warning }));
  if (warning) console.log(warning);
  console.log("ChatGPT 对话\tDSH 会话\t会话 ID\t最近转发");
  for (const r of output) console.log([r.gpt ? "https://chatgpt.com/c/" + r.gpt : "—",
    r.title + (r.defaultTarget ? " [默认]" : ""), r.dsh, r.status].join("\t"));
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
    const result = await mesh.unary(service, "get_sessions", { agent: "dsh" }, opts);
    showList(result.sessions);
    return;
  }
  const { session_id, text, client_msg_id } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!/^dsh:session-[a-f0-9-]{36}$/i.test(session_id)) throw Error("Invalid DSH target");
  if (process.argv.includes("--check")) {
    const result = await mesh.unary(service, "get_sessions", { agent: "dsh" }, opts);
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
