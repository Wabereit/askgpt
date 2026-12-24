# AskGPT 1.3.8（Windows / DSH Desktop / Edge）

AskGPT 是一个基于 Edge 浏览器扩展的本地自动化辅助工具，目的是减少在项目和 ChatGPT 网页之间来回切换：它把当前项目中的问题送进**你自己已登录的 ChatGPT 网页**，再把回答带回项目。

工作方式：DSH Desktop 通过本地 relay 把问题交给 Edge 扩展，扩展在你打开的 ChatGPT 页面里按正常方式输入、发送并读取回答，再把回答返回给 DSH。

> **非官方声明**：AskGPT 不是 OpenAI 官方产品，也未获 OpenAI 认可、赞助或授权；它**不调用 OpenAI 官方 API**，只是操作用户自己已经打开的 ChatGPT 网页。使用本工具即表示你自行遵守 ChatGPT 与 Microsoft Edge 的服务条款，并**自行承担使用风险**。

- 不使用 OpenAI API Key，不调用官方 API；不读取也不保存 ChatGPT 账号、Cookie、Token 或聊天记录。
- 不包含任何人的 ChatGPT 对话 ID、账号或测试数据；默认对话是 `current`（跟随当前打开的 ChatGPT 标签页）。
- 这里的所有组件都在本机运行：relay 只监听 `127.0.0.1:8765`，扩展只连接本机 relay 与 `https://chatgpt.com`。
- 本项目的内部技术标识（插件包名 `chatgpt-commander-bridge`、安装目录 `%USERPROFILE%\.dsh\chatgpt-commander-bridge`、连接器 agent `chatgpt-web`、工具名 `chatgpt_ask` / `chatgpt_bridge_status`）沿用旧名，以兼容已安装环境；它们只是内部 ID，不代表项目对外名称。

---

## 让 AI 搭子帮你一键安装

把下面这段提示词直接复制给**任意 AI 助手 / Coding Agent**，它可以替你完成下载、解压、校验、安装脚本和 relay 启动检查：

```text
请帮我在这台 Windows 电脑上安装 GitHub 仓库 Wabereit/askgpt 的 AskGPT（非官方工具，包含 Edge 扩展、本地 relay 和 DSH Desktop 插件）。按以下步骤执行，不要跳过校验：

1. 先阅读仓库 README.md，确认本机满足前置条件：Windows 10/11、已安装 DSH Desktop、Microsoft Edge、Python 3（3.8+）。缺少必需组件就停下来告诉我缺什么、怎么安装。
2. 从最新 Release 下载名称匹配 askgpt-*-windows.zip 的安装包（Release 页面：https://github.com/Wabereit/askgpt/releases/latest ）。可用 GitHub API 查询资产下载链接：
   https://api.github.com/repos/Wabereit/askgpt/releases/latest
   把 zip 保存到 %USERPROFILE%\AskGPT 并解压；解压后会得到 %USERPROFILE%\AskGPT\askgpt-<版本>\ 目录（例如 askgpt-1.3.8）。
3. 在解压目录中按包内 SHA256SUMS.txt 校验：逐行核对清单中每个文件的 SHA-256（PowerShell 可用 Get-FileHash -Algorithm SHA256 <文件>），有任何不一致就停止并告诉我，不要继续安装。
4. 进入解压后的 askgpt-<版本> 目录（install.ps1 所在目录），执行安装脚本：
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ConversationId current
   `current` 表示跟随我在 Edge 中当前打开并轮询的 ChatGPT 标签页；如果我在对话中给出了自己的 ChatGPT 对话链接，请把 current 换成该链接，例如 https://chatgpt.com/c/<对话ID>。只在需要时加 -SkipConnector；不要加 -Force。
5. 检查 Python 3 可用，并在后台启动 relay（%USERPROFILE%\.dsh\chatgpt-commander-bridge\start-relay.cmd，或在该目录运行 python relay.py），保持它运行；然后访问 http://127.0.0.1:8765/health，确认返回 ok: true。启动失败就如实转告错误原文。
6. 安全限制：不得读取、索取或保存我的 ChatGPT 账号、密码、Cookie、Token，也不要尝试代替我登录或绕过登录。
7. 脚本能做的部分完成后，明确告诉我仍需我手动完成：
   - 在 Edge 打开 edge://extensions，开启“开发人员模式”，选择“加载解压缩的扩展”，加载 %USERPROFILE%\.dsh\chatgpt-commander-bridge\extension；
   - 在 Edge 中登录我自己的 ChatGPT 账号，并打开我要用的对话页（保持标签页打开）；
   - 重启 DSH Desktop，然后确认 DSH 中能使用 chatgpt_ask。
```

> 说明：AI 搭子需要具备**下载文件**和**运行 PowerShell** 的能力；Edge 扩展加载、ChatGPT 登录以及重启 DSH Desktop 都无法由脚本代劳。不要把这套安装描述为“完全无需手动”。（`setup.cmd` 只是 `install.ps1` 的双击包装，参数与上面相同。）

---

## 1. 前置条件

| 组件 | 是否必需 | 说明 |
| --- | --- | --- |
| Windows 10/11 | 必需 | 安装脚本为 PowerShell 脚本 |
| DSH Desktop | 必需 | 提供 DSH 插件运行时和 `chatgpt_ask` / `chatgpt_bridge_status` 工具 |
| Microsoft Edge | 必需 | 用于加载解压缩的扩展，并登录你自己的 ChatGPT |
| 一个 ChatGPT 网页账号 | 必需 | 由你自己在 Edge 中登录，本包不携带、不索取账号信息 |
| Python 3（3.8+） | 必需 | 运行 `relay.py`，只用标准库，无需 `pip install` |
| Node.js（18+） | 可选 | 仅用于连接器的注册脚本、测试脚本；DSH 插件本身由 DSH Desktop 运行 |
| Agents Anywhere Connector | 可选 | 仅当你想使用 `connector_subagent(agent:"chatgpt-web")` 时需要；需要 Node.js 和 DSH 自带的 `meshcall` |
| PowerShell 5.1 或 7 | 必需 | Windows 自带 PowerShell 5.1 即可 |

Python 安装时请勾选 **Add python.exe to PATH**；也可以在安装/运行时指定 `py -3`。未安装 Python 时 `start-relay.cmd` 会给出明确错误与安装指引（窗口内为英文提示，中文步骤见本 README）。

---

## 2. 安装

1. 将 zip 解压到一个**固定目录**（例如 `D:\tools\chatgpt-commander-bridge`），不要直接在压缩包里运行。
2. 双击 `setup.cmd`，或在 PowerShell 中运行：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   ```

   安装脚本会把文件安装到 `%USERPROFILE%\.dsh`：

   | 内容 | 目标路径 |
   | --- | --- |
   | relay、配置、启动器、本 README、Edge 扩展 | `%USERPROFILE%\.dsh\chatgpt-commander-bridge\` |
   | Edge 扩展（加载解压缩用） | `%USERPROFILE%\.dsh\chatgpt-commander-bridge\extension\` |
   | DSH 插件（全局加载位置） | `%USERPROFILE%\.dsh\profiles\node_modules\chatgpt-commander-bridge\` |
   | 全局插件注册 | `%USERPROFILE%\.dsh\cordis.patch.yml`（以 `- insert:` 追加桥接条目，不覆盖已有配置） |
   | 安装清单与备份 | `%USERPROFILE%\.dsh\.chatgpt-bridge-backup\` |
   | 可选连接器适配器 | `%USERPROFILE%\.dsh\connectors\chatgpt\`（仅检测到 Node + Connector 时） |

3. **填写你自己的 ChatGPT 连接**：安装过程中会询问你的 ChatGPT 对话链接或 ID，可输入：

   - `https://chatgpt.com/c/<你的对话ID>`，或只输入 `<你的对话ID>`；
   - 直接回车（留空）= `current`，表示跟随你在 Edge 中当前打开并轮询的 ChatGPT 标签页。

   也可以随时手动编辑 `%USERPROFILE%\.dsh\chatgpt-commander-bridge\config.json`：

   ```json
   {
     "conversationId": "current",
     "port": 8765,
     "relayUrl": "http://127.0.0.1:8765"
   }
   ```

   - `conversationId`：`current` 或具体对话 ID。填好后重启 relay 生效。
   - `port`：relay 端口，默认 `8765`。扩展当前固定连接 `127.0.0.1:8765`；非必要不要改，如确需修改，还必须同步修改扩展的 `background.js` 与 `manifest.json` 并重新加载扩展。
   - `relayUrl`：DSH 插件访问 relay 的地址，默认 `http://127.0.0.1:8765`（可直接写 `http://127.0.0.1:8765`）。

   非交互安装示例：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ConversationId "https://chatgpt.com/c/<你的对话ID>"
   ```

   安装脚本参数：

   | 参数 | 作用 |
   | --- | --- |
   | `-DshHome <路径>` | 安装到指定 DSH 数据目录（默认 `%USERPROFILE%\.dsh`），用于隔离测试 |
   | `-ConversationId <链接或ID>` | 直接指定对话；省略时交互询问，留空为 `current` |
   | `-SkipConnector` | 不安装可选的连接器适配器 |
   | `-RegisterConnector` | 检测到 Node 与 Agents Anywhere Connector 时尝试自动执行注册脚本（默认只提示，不自动改动 Connector 状态） |
   | `-NonInteractive` | 不提问；未提供 `-ConversationId` 时使用 `current` |
   | `-Force` | 允许覆盖已有安装（普通重装无需此参数） |

   安装是幂等的：重复运行不会重复追加全局注册，也不会覆盖无关的 `cordis.patch.yml` 条目；已有配置在修改前会备份到 `.chatgpt-bridge-backup\run-<时间>\`。

### 2.1 在 Edge 中加载扩展并登录自己的 ChatGPT

1. 打开 Edge，在地址栏输入 `edge://extensions`。
2. 打开左侧/页面上的 **开发人员模式**。
3. 点击 **加载解压缩的扩展**，选择：

   ```text
   %USERPROFILE%\.dsh\chatgpt-commander-bridge\extension
   ```

4. 建议在扩展栏中把 **AskGPT** 固定（显示在工具栏），方便确认已启用。
5. 在 Edge 中打开 `https://chatgpt.com`，**登录你自己的 ChatGPT 账号**。
6. 打开你要用于桥接的对话页（`https://chatgpt.com/c/<对话ID>`）：
   - 如果配置文件里填了具体 ID，请打开**那个对话**；
   - 如果配置是 `current`，打开任意一个 ChatGPT 对话页即可；
   - 保持该标签页打开，不要关闭或让页面休眠。若同时开多个 ChatGPT 标签页，建议只保留要用的那个，避免 `current` 指向不确定。
7. 页面刷新后，扩展会自动开始轮询本机 relay。你不需要在页面上做其他操作，也不会出现额外弹窗。

> 扩展只在 `https://chatgpt.com` 页面里运行，使用页面正常的输入框和发送按钮；不会读取 Cookie、localStorage 令牌、密码输入框或网络请求内容，也不介入登录流程。

### 2.2 启动 relay

双击 `%USERPROFILE%\.dsh\chatgpt-commander-bridge\start-relay.cmd`，保持窗口打开；它会自动检测 `py -3` / `python` / `python3`。输出中会显示：

```text
relay: listening on http://127.0.0.1:8765 (default conversation current)
relay: only loopback is bound; press Ctrl+C to stop
```

也可以用命令行：

```powershell
cd "$env:USERPROFILE\.dsh\chatgpt-commander-bridge"
python relay.py
# 或临时指定对话 / 端口：
python relay.py --conversation-id "https://chatgpt.com/c/<对话ID>"
python relay.py --port 8765
```

优先级：命令行参数 > 环境变量（`CHATGPT_CONVERSATION_ID`、`CHATGPT_BRIDGE_PORT`）> `config.json` > 默认值（`current` / `8765`）。

> 本包**不会**设置开机启动，也不会创建计划任务或修改注册表。请按需手动启动 relay；关闭窗口即停止。

### 2.3 验证连接

1. 打开新的 PowerShell，执行健康检查：

   ```powershell
   Invoke-RestMethod http://127.0.0.1:8765/health | ConvertTo-Json -Depth 5
   ```

   应返回 `ok: true`，并带有 `defaultConversationId`（`current` 或你的对话 ID）。

2. 确认 Edge 中已打开并登录 ChatGPT，且扩展已加载、标签页保持打开。
3. **重启 DSH Desktop**（让刚安装的全局插件生效；安装脚本不会自动重启 DSH）。
4. 在 DSH 新会话中调用 `chatgpt_bridge_status`，应显示 relay 可达；然后调用 `chatgpt_ask`：

   ```json
   { "text": "用一句话介绍你自己", "timeoutSec": 60 }
   ```

   回答会作为工具结果返回。`chatgpt_ask` 默认超时 300 秒，最大 900 秒；同一时间只能有一个问题在途（409 表示忙碌，504 表示等待超时）。

---

## 3. 在 DSH 中使用

- `chatgpt_bridge_status`：检查 relay 是否可达、当前默认对话、已有连接状态。
- `chatgpt_ask`：`text` 必填，`timeoutSec` 可选。会把文本发送到你在 Edge 中登录的 ChatGPT 页面。
- `connector_subagent(agent:"chatgpt-web")`（旧会话 / 可选连接器模式）：如果你安装并注册了连接器，可在支持 Connector 子代理的旧会话中用此方式访问同一个 relay。**没有 Agents Anywhere Connector 或 Node 时此功能不可用**，但不影响 `chatgpt_ask`。

连接器注册（可选，手动）：

```powershell
cd "$env:USERPROFILE\.dsh\connectors\chatgpt"
node register.mjs add      # 注册 chatgpt-web（ACP）
node register.mjs list     # 查看状态
node register.mjs remove   # 取消注册
```

脚本需要：Node.js、DSH 自带的 `meshcall`、正在运行的 Agents Anywhere Connector（本地管理文件通常位于 `%USERPROFILE%\.agents-anywhere\connector-v3\local-admin.json`）。若找不到这些组件，脚本会给出明确错误并以退出码 2 结束；此时可跳过连接器，只使用 `chatgpt_ask`。自定义 DSH 目录可设置环境变量 `DSH_HOME`，relay 地址可用 `CHATGPT_RELAY_URL` 覆盖。

---

## 4. 常见故障

| 现象 | 排查 |
| --- | --- |
| DSH 调用工具报连接失败 | relay 是否在运行？执行 `Invoke-RestMethod http://127.0.0.1:8765/health`。确认 DSH 重启过。 |
| `/health` 正常，但 `chatgpt_ask` 超时 | Edge 中 ChatGPT 标签页是否打开、已登录、扩展是否启用？标签页是否被 Edge 休眠？`current` 模式是否开了多个 ChatGPT 标签页？页面 DOM 变化时可能需要更新扩展选择器。 |
| 提示对话不匹配 / 找不到轮询页面 | 配置了具体对话 ID 时，Edge 必须打开 `https://chatgpt.com/c/<该ID>`；或把 `conversationId` 改为 `current` 并重启 relay。 |
| `chatgpt_ask` 返回 409 | 上一个问题仍在处理中，等它结束再问。 |
| 端口 8765 被占用 | 关闭占用端口的进程；若改端口，需同步修改扩展（见 2 节说明）。 |
| `start-relay.cmd` 提示 `Python 3 was not found` | 安装 Python 3 并勾选 Add to PATH，重新打开终端。 |
| 重装后工具不出现 | 确认 `%USERPROFILE%\.dsh\cordis.patch.yml` 中有 `chatgpt-commander-bridge` 条目且没有 YAML 缩进错误；重启 DSH Desktop。 |
| 扩展加载后无反应 | `edge://extensions` 中扩展是否启用；在 ChatGPT 页面按 F12 查看 Console 是否有 `[ChatGPT Bridge]` 日志；必要时在扩展页面点击“重新加载”。 |
| 连接器注册失败 | 仅影响可选功能。检查 Node、`meshcall` 与 Agents Anywhere Connector 是否在运行；或直接忽略，继续使用 `chatgpt_ask`。 |

更多自检可运行包根目录的 `verify.ps1`（在临时目录中模拟安装、重装、卸载和回滚，不会改动真实的 `%USERPROFILE%\.dsh`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\verify.ps1
```

---

## 5. 卸载与回滚

```powershell
# 默认卸载：删除插件、relay/扩展文件、配置，以及本安装器添加的全局注册条目；
# 若 cordis.patch.yml 原本不存在且删除条目后只剩注释，会删除该文件。
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

# 恢复安装前的 cordis / 插件 / 连接器备份（回滚）
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -RestoreBackup

# 卸载但保留 config.json（下次安装可沿用对话设置）
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -KeepConfig

# 指定 DSH 目录；可选：-UnregisterConnector 取消 chatgpt-web 注册、-SkipConnector 跳过连接器
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -DshHome "<路径>"
```

卸载前会在 `.chatgpt-bridge-backup\uninstall-<时间>\` 再备份一次，便于手工恢复。卸载脚本**不会**自动移除 Edge 中已加载的扩展：请到 `edge://extensions` 手动移除 **AskGPT**。若你注册了可选连接器且希望取消，请使用 `-UnregisterConnector` 或手动运行 `node register.mjs remove`。**重启 DSH Desktop** 后插件工具消失。

> 若安装前 `cordis.patch.yml` 已存在无关条目，卸载只删除本安装器添加的桥接 `- insert:` 块，其他内容保持原样；使用 `-RestoreBackup` 则会恢复为安装前保存的完整文件（可能覆盖安装后你对该文件的其他改动，使用前请留意）。

---

## 6. 隐私说明

- 本包不包含任何账号、Cookie、Token、密码、API Key、聊天记录、个人会话数据或个人测试输出；不索取这些信息。
- 本包不收集遥测，不向外部服务器发送数据（除 relay 把问题提交给你自己浏览器中的 ChatGPT 页面外）。
- relay 只监听本机回环地址 `127.0.0.1`，不监听局域网；扩展以 `credentials: "omit"` 访问 relay，不使用凭据。
- 本地保存的 `config.json` 只包含**你自己填写的对话 ID/链接、端口与 relay 地址**，不包含登录凭据；如不需要可随时删除。
- 备份目录 `.chatgpt-bridge-backup` 保存的是配置文件与插件文件的副本（可能包含你原先的 `cordis.patch.yml` 内容），卸载后可自行删除该目录。

---

## 7. 目录结构

```text
askgpt-1.3.8/
├─ install.ps1 / setup.cmd / uninstall.ps1
├─ verify.ps1                  自检脚本（临时目录，不污染真实配置）
├─ relay.py                    本地 relay（Python 标准库）
├─ start-relay.cmd             relay 启动器（自动检测 Python 3）
├─ config.example.json         配置示例
├─ extension/                  Edge MV3 扩展（加载解压缩目录，显示名 AskGPT）
├─ plugin/                     DSH 插件源码（安装到 profiles\node_modules）
├─ connector/                  可选 ACP 连接器适配器与注册脚本
├─ mock_test.py                协议/mock 测试
├─ reader_fixture_test.js      页面夹具测试（Node）
├─ LICENSE                     GPL-3.0 许可证（含版权声明）
├─ SHA256SUMS.txt              包内文件校验和
└─ README.md                   本文件
```

第三方依赖：无。Python 仅用标准库；Node 仅用于可选测试/连接器注册；DSH 插件依赖 DSH Desktop 运行时自身提供的接口。`mock_test.py` / `verify.ps1` 不依赖真实 ChatGPT 账号。

---

## 8. 已知限制

- 连接器（`connector_subagent(agent:"chatgpt-web")`）为可选功能，要求接收者有 Agents Anywhere Connector 与 Node.js。
- 扩展使用 ChatGPT 页面现有 DOM 选择器，ChatGPT 页面结构变化时可能需要更新选择器并重新加载扩展。
- 扩展固定连接 `http://127.0.0.1:8765`；修改 relay 端口需要同步修改扩展文件。
- 需要保持 Edge 中已登录的 ChatGPT 标签页打开；浏览器休眠标签页可能导致请求超时。
- 本包未在全新机器上覆盖所有 Windows/Edge/DSH 版本组合；自检脚本中的 mock 测试不替代真实 ChatGPT 端到端验证。

---

## 9. 许可证与版权

Copyright (C) 2026 wabereit

AskGPT 以 **GNU General Public License v3.0（GPL-3.0）** 发布。完整许可证文本见根目录 [LICENSE](LICENSE)：其中包含未经修改的 GPL-3.0 官方正文，开头附有本项目的版权声明与标准许可声明。

你可以自由使用、修改和再分发本软件；再分发时须继续以 GPL-3.0 提供源码并保留版权声明。本软件按“现状”提供，不附带任何明示或默示担保，详见许可证正文。

再次说明：AskGPT 是非官方工具，与 OpenAI 无关联，不调用 OpenAI 官方 API，不保存账号、Cookie 或聊天记录；使用者应遵守 ChatGPT 与 Microsoft Edge 的服务条款，风险自担。

## 网页转发和会话查询

需要 Node.js、DSH Desktop 和 Agents Anywhere Connector。在安装目录（默认 %USERPROFILE%\.dsh\chatgpt-commander-bridge）创建 UTF-8 文件 `todsh.target`，写入一行 dsh:session-<UUID>。重启中继，重新加载扩展并刷新网页。

在 ChatGPT 输入 todsh 加空格和正文，按回车或点击发送。扩展拦截提交，发往默认 DSH 会话，附上网页链接。Shift+Enter 换行。失败保留草稿。网页本身仍可读取输入内容。

- tolist 显示所有成功转发关系及连接器可见的 DSH 会话。网页额外列出已加载侧栏中的未关联对话。没有记录不代表从未联系过。默认目标仅表示路由设置。
- toshow 仅显示当前对话的对应详情。网页按地址中的对话 ID 筛选。DSH 使用当前会话 ID，命令行为 node todsh.mjs toshow dsh:session-<UUID>，也可设置 DSH_SESSION_ID。无法定位时不会自动使用默认目标。
- 两端均支持带斜杠的指令。网页指令由扩展拦截，不提交聊天消息。重启中继、重载扩展并刷新网页后生效。历史目录 todsh-history 仅保存两端 ID 和最近转发时间。

网页默认打开关系图，可切换到列表。当前 GPT 对话置顶，实线表示成功转发，虚线仅表示默认目标。无转发记录的 DSH 会话默认折叠，搜索标题或 ID 时自动展开匹配项。

关系图支持拖动两端卡片，连线跟随，松手后自动回位。启用系统减少动态效果时直接复位。

气泡两端阻尼为 1×，离开端点后快速升高，在行程的 20% 至 80% 保持峰值。峰值滑杆范围 1–6×，默认 6×。显示实时阻尼、跟随时间常数和拖动位移，设置保存在本地。
