# AgentDock 1.0.0-beta.3 本机安装

要求 Node ≥ 22.13、macOS 或 Linux、本机私有 Unix socket。Node 23 部分版本可能输出内置 SQLite 实验性警告。无需数据库服务或第三方模型 API。

## 安装方式

推荐直接使用 [README 中的 npx 配置](../README.md#接入与使用)。如果需要打印 Sidecar 配置，可执行 `npx -y agentdock-local@1.0.0-beta.3 antigravity-sidecar-config`。

也可手动安装：

- 源码：在 `agentdock` 项目目录 `npm ci && npm run build`，以下以 `node dist/cli.js` 表示命令。
- 本地 npm 包：在独立目录执行 `npm install --ignore-scripts /absolute/path/agentdock-local-1.0.0-beta.3.tgz`，改用 `./node_modules/.bin/agentdock`。不要移动已被客户端引用的 Node 与安装目录。

`node dist/cli.js install` 只打印三端配置。`node dist/cli.js install --project /absolute/project` 仅在指定项目中创建 Claude 的 `.mcp.json`、Codex 的 `.codex/config.toml` 和反重力的 `.agents/plugins/agentdock/`。已有不同配置时拒绝覆盖，请手动合并打印出的片段。客户端需允许项目配置并重新加载。可用 `antigravity-setup --project /absolute/project` 单独安装反重力项目插件。

**不会修改用户全局设置。** Antigravity 发送需要 App 启动 [Sidecar](https://antigravity.google/docs/sidecars/)。`node dist/cli.js antigravity-sidecar-config` 只打印清单。若已有 Sidecar，确认 Node、CLI 路径正确且 App 仍启用它。没有时由用户决定是否启用，清单位置为 `~/.gemini/config/sidecars/agentdock/sidecar.json`，全局选项 `sidecars.agentdock.enabled`。MCP、终端和 Sidecar 必须使用同一个 AGENTDOCK_HOME。不要把宿主鉴权环境复制到 Shell。

如果已有 MCP 引用相同 `dist/cli.js mcp` 命令，就不用重复安装，请重新加载所有正在运行的 AgentDock MCP。若仍看到 `agentdock_accept_and_wait`，说明宿主仍在用旧进程或缓存。协议 6 的内存凭据不迁移。Beta.1 和 Beta.2 共用协议 7 的数据库。旧项目插件的 rules 也要一并更新。卸载时只撤销本项目的配置项；不删除用户数据或停止其他进程。

### 从 Beta.1 升级

旧 Hub 不支持 T3。重载所有 AgentDock MCP 后，让受管 Hub 空闲约 100 秒。这段时间避免使用 `list`、`status` 和其他 Hub 查询，以免重置计时。新版 MCP 遇到旧 Hub 会停止续心跳。下一次操作会自动拉起新版。若使用手动启动的前台 Hub，请在任务结束后单独重启它。不要删除 socket 或数据库。

## T3 Code 中的 Claude Code

沿用 Claude Code 的 AgentDock MCP 配置。当前聊天需可执行 Bash，能读取宿主提供的 T3 线程、Claude 会话及私有收件地址，并能运行 `claude agents --json`。以下命令由当前窗口的 Agent 执行。项目目录不同可使用 `agentdock_help` 给出的绝对路径。

```sh
node dist/cli.js self check                 # 只读检查，不绑定、不发信
node dist/cli.js self bind 后端             # 可选，首次绑定时指定名称
node dist/cli.js self connect 架构师        # 自动绑定或复用，记录用户指定的目标
printf '%s' '{}' | node dist/cli.js self call status
```

后续 `self call METHOD` 接受相同的 JSON 字段，省略 `connectionToken`。发信、答复、复核和断开均沿用原协议。只在用户明确要求或同意后发起断开。注册和连接使用当前 T3 线程，即使 Claude 会话换了 UUID 也复用同一身份。若之前给 Claude 收件箱发过配对请求，未认领的请求五分钟后过期，重名时可等过期后再取该名。不要在 T3 内重发 Claude 自配对。

Hub 用本机 `t3 thread send` 向指定原线程回信。请确保启动 Hub 的环境可找到 T3 CLI，可使用 `T3CODE_CLI_PATH` 绝对路径、`PATH` 或用户目录下的 `.local/bin/t3`、`.t3/bin/t3`。默认使用本机 T3 数据目录，若设置了 `T3CODE_HOME`，各入口应一致。`written_to_claude_inbox` 无法证明 T3 收到消息。`t3_submitted` 仅确认提交，`unknown` 时先核对原窗口。

本地身份依赖当前 Shell 的宿主环境，并核对本机 Claude 进程和私有 socket。它用于减少误绑定，无法隔离同一系统用户下的其他程序。`async-v7/t3-local.key` 与注册库应一并保留，密钥丢失后原 T3 身份无法推导。不要把它发给模型或其他用户。

## 独立终端及其他客户端

```sh
node dist/cli.js list
node dist/cli.js register codex "$THREAD_ID" 架构师
node dist/cli.js register claude-code "$SESSION_ID" 后端
node dist/cli.js register antigravity "$CONVERSATION_ID" 评审
# 各自原窗口认领后：
node dist/cli.js send 架构师 '继续'
node dist/cli.js status 架构师
node dist/cli.js status --message "$MESSAGE_ID"
```

注册会发送一次配对消息。已绑定但丢失凭据时，由本地用户明确要求恢复，在原会话用同一宿主和 UUID 调用 `agentdock_register`（`recover=true`），再认领新配对消息。身份和名称不变，旧凭据失效。不要把凭据粘贴到别的聊天。

发给已知 UUID 的单向正文：`node dist/cli.js send --host codex --session "$THREAD_ID" '你好'`。直接发送支持 `codex`、`claude-code`、`antigravity`、`t3`，其中 `t3` 要用 T3 原线程 UUID。保留旧 `send <UUID> <消息>`（仅 Antigravity）、`claude-send <UUID|uds:地址|name:唯一名称> <消息>`。普通 Shell 不伪装成已注册 Agent。高级接口 `node dist/cli.js call <方法>` 从标准输入读取与 MCP 相同的 JSON 参数，方法省略 `agentdock_` 前缀；请勿将配对码或凭据放到命令行历史。

详见 [使用说明](../README.md) 和 [验证记录](verification-async.md)。本地打包执行 `npm run release:local`，以 `release/delivery.json`、`release/SHA256SUMS` 为准。旧版本归档不包含本次改动。
