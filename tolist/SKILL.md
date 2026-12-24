---
name: tolist
description: "用户输入 tolist 或 /tolist 时，列出 ChatGPT 网页对话与 DSH 会话的对应关系。"
---

执行只读命令：

~~~powershell
node "$HOME\.dsh\chatgpt-commander-bridge\todsh.mjs" tolist
~~~

按最近转发时间列出网页链接、DSH 会话标题和 ID。单独标注当前默认目标，不能据此推测旧消息的来源。无记录时如实说明。不要发消息或修改路由。
