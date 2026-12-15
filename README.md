# AgentDock · 搭桥

**让 Codex、Claude Code 和 Antigravity 里已有的会话，互相发消息、接着干活。**

![Codex 发现 v7 漏了一行，Claude Code 补跑全量数据，Antigravity 修订后重提，双方确认 v7.1。](docs/images/collaboration.gif)

## 使用场景

**在 Codex 里，打开之前跑数据的对话。**

> **你：** 用 AgentDock 注册这个会话，线程 UUID 是 `<UUID>`。配对好后告诉我名称。
>
> **Codex：** 已配对，这个会话叫 `codex-1a2b3c4d`。

**切到已注册的 Antigravity 会话，输入 Codex 刚返回的名称。**

> **你：** 连接 `codex-1a2b3c4d`。
>
> **Antigravity：** 已连接 `codex-1a2b3c4d`。
>
> **你：** 让 Codex 把第三项也改成跑全量，单独整理一个文件。跑完告诉我。
>
> **Antigravity → Codex：** 第三项也跑全量，结果单独存一份。跑完把路径发我。
>
> **Codex → Antigravity：** 跑完了，文件在 `results/第三项.csv`。
>
> **Antigravity：** Codex 已经跑完了。要用 `results/第三项.csv` 更新报告吗？

## 接入与使用

### 1. 配置 MCP

客户端能运行 npm 自带的 `npx`，就可以直接复制配置。首次启动时，`npx` 会按需下载指定版本的 AgentDock，无需手动安装或填写本机路径。

**Claude Code / T3 Code 里的 Claude Code**：将以下 JSON 保存到项目根目录的 `.mcp.json`。已有 `mcpServers` 时，只添加 `agentdock` 这一项。

**Antigravity**：在 MCP 设置中合并同一份 JSON，并按[安装指南](docs/DELIVERY.md)启用 Sidecar。

```json
{
  "mcpServers": {
    "agentdock": {
      "command": "npx",
      "args": ["-y", "agentdock-local@1.0.0-beta.3", "mcp"]
    }
  }
}
```

**Codex 官方 App**：在项目的 `.codex/config.toml` 中添加以下配置，并确认本机支持 `codex queue`。

```toml
[mcp_servers.agentdock]
command = "npx"
args = ["-y", "agentdock-local@1.0.0-beta.3", "mcp"]
```

### 2. 重新加载 MCP

在参与协作的客户端中重新加载 MCP。看到 `agentdock_register` 后，按[上面的对话](#使用场景)注册原会话，再用返回的名称连接。

<details>
<summary>开发者：从 Git 克隆并运行本地源码</summary>

```sh
git clone https://github.com/Mrxyy/AgentDock.git AgentDock
cd AgentDock
npm ci
npm run build
node dist/cli.js install
```

最后一条命令只打印配置。要运行本地源码，请用输出中的配置替换上面的 `npx` 配置。

</details>

## 实现原理

MCP 发出指令，本机 Hub 按名字找到原会话，调用对应客户端的收件接口。需要回信时，Hub 把任务记在 SQLite 里。**等的是任务，不是一次挂起的工具调用。**

| [![普通消息：结果留在接收窗口。](docs/images/send-scene.png)](docs/images/send-scene.png) | [![请求答复：最终答案回到发起窗口。](docs/images/request-scene.png)](docs/images/request-scene.png) | [![联合复核：双方确认同一版本和文件。](docs/images/review-scene.png)](docs/images/review-scene.png) |
| :---: | :---: | :---: |
