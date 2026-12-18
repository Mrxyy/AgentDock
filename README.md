# AgentDock · 搭桥

**连接 Codex、Claude Code 和 Antigravity 的已有会话，也可以一句话创建新的 CLI 会话，让它们一起干活。**

![Codex 发现 v7 漏了一行，Claude Code 补跑全量数据，Antigravity 修订后重提，双方确认 v7.1。](docs/images/collaboration.gif)

## 使用场景

### 创建并连接 · Create & Connect（仅 CLI）

在已接入 AgentDock 的 Claude Code 里说：

> **你：** 在当前项目里，帮我新建一个 Codex 和一个 Antigravity 会话，连上它们。
>
> **Claude Code：** 已连接 `codex-a83f2190` 和 `antigravity-b72e9301`。
>
> **你：** 让 Codex 检查刚才的修改，Antigravity 跑测试，分别回信。

以上名称仅为示例。AgentDock 在后台启动本机已安装并登录的 `codex`、`claude` 或 `agy`，自动命名、配对和连接。新会话只做初始化，不复制原聊天，不打开桌面 App。创建和任务执行会使用对应 CLI 的模型额度。[前置配置、权限与关闭方式](docs/DELIVERY.md#创建并连接-cli-会话)。

### 连接已有会话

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

**Antigravity CLI**：在 `agy` 的 MCP 配置中按下方 JSON 配好名为 `agentdock` 的服务。仅向已有的 **Antigravity App** 会话投递时，才需按[安装指南](docs/DELIVERY.md)启用 Sidecar。

```json
{
  "mcpServers": {
    "agentdock": {
      "command": "npx",
      "args": ["-y", "agentdock-local@1.0.0-beta.5", "mcp"]
    }
  }
}
```

**Codex CLI / 官方 App**：在项目的 `.codex/config.toml` 中添加以下配置，并确认本机支持 `codex queue`。

```toml
[mcp_servers.agentdock]
command = "npx"
args = ["-y", "agentdock-local@1.0.0-beta.5", "mcp"]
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

最后一条命令只打印配置。要运行本地源码，请用输出中的配置替换上面的 `npx` 配置。自本地版 `1.0.0-beta.5` 起，使用 `node dist/cli.js doctor` 或 `agentdock_doctor` 检查 Hub 版本和 CLI 路径。若版本不一致或批量启动部分失败，请按[升级与重试说明](docs/DELIVERY.md#创建并连接-cli-会话)处理，不要整批重建。

</details>

## 实现原理

MCP 发出指令，本机 Hub 按名字找到原会话，调用对应客户端的收件接口。需要回信时，Hub 把任务记在 SQLite 里。**等的是任务，不是一次挂起的工具调用。**

| [![普通消息：结果留在接收窗口。](docs/images/send-scene.png)](docs/images/send-scene.png) | [![请求答复：最终答案回到发起窗口。](docs/images/request-scene.png)](docs/images/request-scene.png) | [![联合复核：双方确认同一版本和文件。](docs/images/review-scene.png)](docs/images/review-scene.png) |
| :---: | :---: | :---: |
