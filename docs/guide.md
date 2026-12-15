# 原会话协作指南

[返回首页](../README.md) · [客户端接入](#接入与使用) · [技术细节](#实现原理)

## 使用场景

你在反重力里反复改了一份报告。另一个 Codex 窗口看过前几版，知道上次哪里算错了。它已经结束输出，停在那儿等下一条消息。

你想让**看过前几版的那个 Codex** 再审一次。还想留在反重力里继续改，等对方真正确认了再交付。

给那条 Codex 会话取名「评审」。现在，在反重力里就可以说：

> 把这份报告交给评审。它提了问题，你就修改、重跑，再把新版送回去。双方确认同一个版本后，再给我最终报告。

**为什么要有“再把新版送回去”这一步？** 有一次，Codex 要求修改 v7。反重力重跑出 v7.1，已经开始交付，Codex 却还在等修订版。两边的消息都送到了，唯独 v7.1 从没送审。

![反重力 B、Hub、Codex A 的联合复核时序。B 重跑后仍待重新提交，虚线展示补交 v7.1、A 通过、B 确认同版的后续步骤。](images/review.png)

这是 `review` 联合复核。日常协作还有两种更简单的用法。**点开看消息走到哪一步就可以停。**

<details>
<summary><strong>只让它做</strong>　「告诉评审，第三项也要单独核对。」</summary>

![单向消息时序。反重力拿到入队回执，Codex 在原窗口工作，无需回信。](images/send.png)

`send` 只发这一条。核对结果留在 Codex 原窗口。反重力不用等，也不会自动收到一份回复。

</details>

<details>
<summary><strong>做完告诉我</strong>　「问评审第三项检查完了吗？把结论告诉我。」</summary>

![异步问答时序。反重力结束本轮，Hub 保留请求 Q1。Codex 报进度不结单，明确答复后才投回反重力。](images/request.png)

`request` 记下谁在等谁的答案。反重力可以结束本轮，Codex 继续核对。等 Codex 明确答复，搭桥再把答案送回最初提问的反重力窗口。

</details>

**自己试一遍**　下载仓库后，用浏览器打开 [交互图](agentdock-blueprint.html)。切换三种场景，试试「收到旧版确认」或「模拟超时」，再走完 v7.1 的验收。只做本地模拟，不发送真实消息。

## 接入与使用

Beta 2 · macOS 或 Linux · 同一台电脑、同一系统用户 · Node.js ≥ 22.13

![第一次把 Codex 原会话注册为评审。本轮结束后保留名字和任务，第二天仍然可以直接点名。](images/identity.png)

### 1. 配置客户端

如果已在首页完成构建和配置，直接跳到[首次绑定](#首次绑定)。若只想配置一个客户端或已有 MCP 配置，在 AgentDock 源码目录执行以下命令。最后一条只打印配置，不写文件。

```sh
npm ci
npm run build
node dist/cli.js install
```

<details>
<summary><strong>Codex 官方桌面 App</strong>　把已经看过报告的线程叫作「评审」</summary>

将输出中 `codex` 的 TOML 内容合并到项目 `.codex/config.toml`，重新加载 MCP。本机 Codex CLI 需支持 `codex queue --help`。

复制目标线程链接，取 `codex://threads/` 后的 UUID。在该线程说：

> 用 AgentDock 把当前 Codex 会话注册为「评审」，线程 UUID 是 `<线程 UUID>`。

</details>

<details>
<summary><strong>Antigravity（反重力）</strong>　把正在跑报告的会话叫作「分析」</summary>

在 AgentDock 源码目录执行，把占位路径换成报告项目的绝对路径。

```sh
node dist/cli.js antigravity-setup --project /absolute/path/to/project
node dist/cli.js antigravity-sidecar-config
```

第一条创建项目插件。第二条打印 Sidecar 配置。按[安装指南](DELIVERY.md)让 App 启用这个转发组件，重新加载项目插件。在报告所在的会话说：

> 用 AgentDock 把当前反重力会话注册为「分析」，会话 UUID 是 `<conversation ID>`。

</details>

<details>
<summary><strong>Claude Code 交互终端</strong>　把另一个项目里的会话也接进来</summary>

将输出中 `claude.mcpServers.agentdock` 合并到项目 `.mcp.json` 的 `mcpServers` 下，键名用 `agentdock`。重新加载 MCP，保持交互终端运行。本机需支持 `claude agents --json`。

用 `/status` 核对当前 Session ID，在这个终端说：

> 用 AgentDock 把当前 Claude Code 会话注册为「数据」，会话 UUID 是 `<Session ID>`。

</details>

<details>
<summary><strong>T3 Code 里的 Claude Code</strong>　从当前聊天直接连接，无需填写 UUID</summary>

沿用 Claude Code 的 MCP 配置。当前聊天需可运行 Bash，本机需有 `claude` 和 `t3` 命令。等「评审」注册好，直接说：

> 用 AgentDock 连接评审。

Agent 在这条聊天的 Bash 中执行 `self connect 评审`，按 T3 线程自动绑定或复用名称。首次想自定义名字，可先说「把当前 T3 会话注册为数据」。

`local_action_required` 表示还要在本窗口执行工具返回的命令。收到 `connected` 才算记住目标。T3 不需要给自己发 Claude 配对消息。

</details>

### 首次绑定

在目标原窗口说「用 AgentDock 把当前会话注册为评审，我的会话 UUID 是 `<填入完整 UUID>`」。需要确认 ID 时，展开上方对应的客户端说明。T3 里的 Claude Code 直接说「用 AgentDock 连接评审」即可。

除 T3 外，注册会给指定会话发一条配对消息。让**收到消息的原会话**在 5 分钟内调用 `agentdock_claim`，私下保留凭据。名字可以自定，也可让搭桥生成一次。

在「分析」里说「用 AgentDock 列出已注册的会话」。看到「评审」就可以点名发消息。可达性显示 `unknown` 时，说明还不能确认对方在线。

### 直接点名，或者记住一个搭档

| 你在「分析」里说 | 接下来会怎样 |
| --- | --- |
| 告诉评审，继续。 | 只发一条，之前无需连接。 |
| 连接评审。 | 记住默认对象。这一步不发任务。 |
| 问它这版还有什么问题，答复后告诉我。 | 答案按本次请求送回。中途需要你补充信息，可以稍后再答。 |
| 断开和评审的连接。 | 发起方发出「我要断开」，对方确认该通知后解除默认关系。双方保留名字。 |

也可以从普通终端直接发一条。结果留在目标原窗口。

```sh
node dist/cli.js send 评审 '第三项也要全量跑，单独整理一个文件。'
```

**下一次不用重新开启等待。** 只要原会话仍可达、没有暂停接收，就能再次点名。任务结束不会自动断开。只有发起方的用户明确要求或同意，才会发起断开。

## 实现原理

### MCP 调用结束了，谁来唤醒原会话？

**MCP 让 Agent 发出指令，宿主自己的收件接口让原会话开始下一轮。** 中间的本机 Hub 记住地址和未完的任务。每条会话沿用自己的上下文、模型、项目目录、工具与权限。搭桥不复制聊天记录，不另开一个 Agent，也不额外调用模型。

![AgentDock 本机架构。会话内 MCP 或终端 CLI 连接自动启动的 Hub，Hub 用 SQLite 保存绑定与任务，分别走 Codex 队列、Claude Code 收件地址、Antigravity Sidecar，T3 独立按线程寻址。](images/architecture.png)

| 目标原会话 | Hub 具体怎么投递 | 当前验证范围 |
| --- | --- | --- |
| Codex 官方 App | `codex queue --thread` 指定原线程 | 实测空闲原线程开始新一轮并输出 |
| Claude Code CLI | `claude agents --json` 匹配 UUID，向唯一私有 socket 写入消息帧 | 实测空闲原终端输出 |
| Antigravity | App 启动的 Sidecar 调用 `agentapi send-message` | 命令已执行，空闲原窗输出待验 |
| T3 中的 Claude Code | `t3 thread send` 投给 T3 线程 ID，区别于内部 Claude 会话 ID | 本地识别和隔离路由通过，真实回信唤醒待验 |

这里的唤醒指**让仍可达、已结束上一轮输出的原会话接着工作**。不会重开已退出的 App。图中双向流程是协议演示，实机证据见[验证记录](verification-async.md)。

### 等半小时也不用挂着一次工具调用

- **认人**　[注册表](../src/registry.ts)把名字绑定到「客户端 + 原会话 ID」。同一个 MCP 进程可以服务多个聊天，发件身份由各自的凭据确认。
- **记事**　[Hub](../src/async-hub.ts)通过私有 Unix socket 接收请求。它先把任务号、双方身份和当前轮次写入 SQLite，再异步投递。30 秒心跳只查可达性，不靠模型轮询。重启后保留任务状态，不自动重发结果不明的消息。
- **回信**　接收方调用 `reply`。[任务状态机](../src/tasks.ts)核对回复者、`taskId` 和 `turnId`。`progress` 只记进度，`final_answer` 才能结束问答。回信再走一次[原生投递](../src/adapters.ts)，单独记录是否成功。

### v7.1 到底什么时候才算通过？

`要求修改 v7` → `重提 v7.1` → `Codex 通过 v7.1` → `反重力核对同一份文件` → **联合通过**

重提保留任务号，换新轮次、新版本和新的 SHA-256 文件指纹。旧回复不能跨轮次生效。两边的 Agent 各自检查文件，Hub 比对双方提交的版本和指纹。只有 `jointlyApproved=true` 才代表联合通过。它无法替模型审文件，也无法阻止模型在聊天里提前宣称完成。

[安装与升级](DELIVERY.md) · [完整协议与开发命令](protocol.md) · [旧流程错位回放](agentdock-flow.html)
