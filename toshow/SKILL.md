---
name: toshow
description: "输入 toshow 或 /toshow 时，只显示当前 DSH 会话的网页来源、最近转发和目标详情。"
---

只显示当前 DSH 会话的网页来源、最近转发和目标详情。按表格展示，保留可点击链接，默认目标与实际转发分开标识。不发送消息。

~~~powershell
node "$HOME\.dsh\chatgpt-commander-bridge\todsh.mjs" toshow
~~~
若环境没有 DSH_SESSION_ID，将当前上下文明确提供的会话 ID 作为 toshow 后的参数。无法确定时请用户指定，禁止猜测或显示所有会话。
