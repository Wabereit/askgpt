---
name: tolist
description: "输入 tolist 或 /tolist 时，列出全部 GPT 与 DSH 会话对应关系，包含无转发记录的 DSH 会话。"
---

列出全部 GPT 与 DSH 会话对应关系，包含无转发记录的 DSH 会话。按表格展示，保留可点击链接，默认目标与实际转发分开标识。不发送消息。

~~~powershell
node "$HOME\.dsh\chatgpt-commander-bridge\todsh.mjs" tolist
~~~
