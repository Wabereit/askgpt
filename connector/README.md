# ChatGPT Web — Agents Anywhere Connector 自定义连接器（可选）

把本机的 AskGPT 本地 relay（默认 HTTP `http://127.0.0.1:8765`，通过 Edge 扩展访问用户已登录的 ChatGPT 页面）
包装成一个 Connector 自定义 agent：

- agent id：`chatgpt-web`
- 名称：`ChatGPT Web`
- 协议：ACP（stdio JSON-RPC）

> 这是**可选组件**。没有安装 Agents Anywhere Connector 或 Node.js 时会跳过连接器，这不会影响 DSH 的 `chatgpt_ask` / `chatgpt_bridge_status` 工具。

## 工作原理

1. Connector 运行时从 `state.db` 的 `custom_agents` 表读取自定义 agent，启动
   `node.exe %USERPROFILE%\.dsh\connectors\chatgpt\acp-server.mjs`。
2. `acp-server.mjs` 用 stdio JSON-RPC 实现 ACP v1 的最小集合：`initialize`、`session/new`、`session/list`、
   `session/load`、`session/prompt`（以及 `cancel`）。一次 `session/prompt` 会把所有文本块拼接后 POST 一次
   `http://127.0.0.1:8765/ask` `{text, timeoutSec}`，把 `reply.text` 以 `agent_message_chunk` 流式返回，
   最后返回 `stopReason: end_turn`。
3. 需要本机 relay 正在运行，并且 Edge 中 MV3 扩展已连接到已登录的 ChatGPT 标签页。Relay 不可用时会返回
   JSON-RPC error `-32000`，错误文本包含 `ChatGPT relay /ask failed (<code>, HTTP <status>)`。
4. 在支持 Connector 子代理的 DSH 会话中，可通过 `connector_subagent(agent:"chatgpt-web")` 调用；Connector 动态查询 agent 列表。

## 环境变量

可在 Connector 的自定义 agent 配置（`state.db` 中 `custom_agents` 行的 env_json）里设置：

- `CHATGPT_RELAY_URL`：默认 `http://127.0.0.1:8765`
- `CHATGPT_ASK_TIMEOUT_SEC`：默认 `280`（relay 会把值限制在允许范围内）

注册脚本还识别：

- `DSH_HOME`：默认 `%USERPROFILE%\.dsh`
- `MESHCALL_PATH`：覆盖 `meshcall/dist/src/index.js` 路径
- `AA_LOCAL_ADMIN_JSON`：覆盖 Connector 的 `local-admin.json` 路径

## 注册 / 查看 / 取消

前提：已安装 Node.js（建议 18+）、DSH Desktop 自带 `meshcall`、Agents Anywhere Connector 正在运行。

```powershell
cd "$env:USERPROFILE\.dsh\connectors\chatgpt"
node register.mjs add      # 注册（已存在则保持并提示）
node register.mjs list     # 查看 Connector 中的 agent 状态
node register.mjs remove   # 取消注册
```

注册脚本会读取 Connector 的本地管理文件（默认 `%USERPROFILE%\.agents-anywhere\connector-v3\local-admin.json`），
通过 `aa.v3.LocalAdmin.open_local_tunnel` 申请 `aa.v3.Agents` scope 来添加/删除自定义 agent。
缺少 Node、`meshcall` 或 Connector 本地文件时，脚本会输出可读错误并以退出码 2 结束。

安装脚本 `install.ps1` 检测到 Node 与 Connector 时会复制本目录；默认只提示如何注册，只有加 `-RegisterConnector` 才会尝试自动运行注册脚本。

## 协议冒烟与测试（不需要真实 ChatGPT）

- `acp-server.mjs`：ACP 适配器本体。
- `test-acp.mjs`：直接启动适配器做 initialize → session/new → session/prompt 冒烟（`node test-acp.mjs`）；relay 未运行时应给出明确错误。
- `smoke-test.mjs`：自带一个本地 mock relay，启动适配器并验证正常回答流式返回与 relay 502 错误分支（`node smoke-test.mjs`），不访问真实 ChatGPT、不读取任何账号数据。

## 卸载 / 回滚

- 优先使用安装包的 `uninstall.ps1`（默认移除本安装器复制到 `connectors\chatgpt` 的适配器；加 `-UnregisterConnector` 会尝试运行 `node register.mjs remove`）。
- 手动：`node register.mjs remove`，或在 Agents Anywhere Desktop 的设备 → Agents 页面中禁用/移除 `ChatGPT Web`。
- 安装器在改动 Connector 目录前会备份到 `%USERPROFILE%\.dsh\.chatgpt-bridge-backup\`，需要时可手动恢复。

## 注意

- 不使用无头浏览器，不内置任何模型路由；只复用本地 relay 驱动的浏览器页面。
- 本目录不包含任何个人路径、个人对话 ID、聊天记录或 `state.db` 备份。
