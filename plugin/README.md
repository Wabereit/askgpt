# AskGPT DSH 插件（内部包名 `chatgpt-commander-bridge`）

AskGPT 的 DeepSeek Harness (DSH) 主机插件，向当前主代理注册两个工具：

- `chatgpt_ask(text, timeoutSec?)`：`POST {relayUrl}/ask`，返回 ChatGPT 页面的回答文本。
- `chatgpt_bridge_status()`：`GET {relayUrl}/health`，返回结构化连接状态（JSON 文本）。

插件只访问本机 relay（默认 `http://127.0.0.1:8765`），relay 再通过 Edge 扩展驱动用户已登录的 ChatGPT 页面。

## Relay 地址与超时

- relay 地址优先级：环境变量 `CHATGPT_BRIDGE_URL` > 插件行配置 `config.relayUrl` > 默认 `http://127.0.0.1:8765`。
- `timeoutSec` 默认 `300`，上限 `900`，必须为正数；HTTP 客户端在 `timeoutSec + 15s` 后中止。
- `chatgpt_ask` 返回 `{ text, timeoutSec, elapsedMs, conversationId? }`，渲染给模型的内容就是回答文本。
- `chatgpt_bridge_status` 返回 `{ ok, reachable, relayUrl, httpStatus?, health?, error?, elapsedMs }`；relay 不可达时返回 `ok:false, reachable:false` 而不是抛异常。

## 错误含义

- `409`：上一个问题尚未完成（busy）。
- `504`：等待 ChatGPT 回答超时，可增大 `timeoutSec`。
- `400`：请求参数被 relay 判定无效。
- 连接被拒绝：relay 未运行或地址不对。
- 参数错误（缺少/空 `text`、类型错误、非正数 `timeoutSec`、未知字段）会在发起网络请求前被拒绝。

## 文件

- `package.json`、`dsh-manifest.json`：包元数据。
- `cordis.patch.yml`：以 bundle 方式安装时插入 `chatgpt-commander-bridge` 行及 `relayUrl` 配置。
- `index.js`：Cordis 入口（`name`、`inject: ['tools']`、`apply(ctx, config)`）；从 DSH 运行时解析 `@deepseek-ai/dsh-tools` 的 `defineTool`，注册两个工具并返回清理函数。
- `lib/bridge.js`：relay URL/超时配置、`askRelay` / `getHealth` 与错误类型。
- `lib/tools.js`：工具参数、输出 schema 与参数校验。
- `test/`：`node:test` 单元测试与内存 mock relay。

## 安装与启用

推荐直接运行安装包中的 `install.ps1`：它会把插件复制到 `%USERPROFILE%\.dsh\profiles\node_modules\chatgpt-commander-bridge`，并在 `%USERPROFILE%\.dsh\cordis.patch.yml` 追加全局注册行：

```yaml
- insert:
    - id: chatgpt-commander-bridge
      name: './profiles/node_modules/chatgpt-commander-bridge/index.js'
      config:
        relayUrl: 'http://127.0.0.1:8765'
```

安装或卸载插件后需要**重启 DSH Desktop**。安装器不会修改 `agent-default-model`、`allowedModels`、人设或 `AGENTS.md`。

> 本分发版不包含 `devtools/`（离线测试用的 DSH 主机包副本）。在有 DSH Desktop 的机器上，如需独立运行单元测试，请设置环境变量 `DSH_TOOLS_PATH` 指向本机 `@deepseek-ai/dsh-tools/lib/index.js`，例如：
>
> ```powershell
> $env:DSH_TOOLS_PATH = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@deepseek-ai\dsh-tools\lib\index.js"
> node --test test/plugin.test.mjs
> ```

## 行为与安全

- 插件自身不监听端口，只作为本机 relay 的 HTTP 客户端，不会主动注入消息。
- relay URL 只允许 `http:` / `https:`。
- 问题文本会出现在你自己的 ChatGPT 页面中；不要在 `text` 中放入密钥、密码等敏感信息。
