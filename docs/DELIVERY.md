# AgentDock 1.0.0-beta.5 本机安装

要求 Node ≥ 22.13、macOS 或 Linux、本机私有 Unix socket。Node 23 部分版本可能输出内置 SQLite 实验性警告。无需数据库服务或第三方模型 API。

## 安装方式

推荐直接使用 [README 中的 npx 配置](../README.md#接入与使用)。如果需要打印 Sidecar 配置，可执行 `npx -y agentdock-local@1.0.0-beta.5 antigravity-sidecar-config`。

也可手动安装：

- 源码：在 `agentdock` 项目目录 `npm ci && npm run build`，以下以 `node dist/cli.js` 表示命令。
- 本地 npm 包：在独立目录执行 `npm install --ignore-scripts /absolute/path/agentdock-local-1.0.0-beta.5.tgz`，改用 `./node_modules/.bin/agentdock`。不要移动已被客户端引用的 Node 与安装目录。

`node dist/cli.js install` 只打印三端配置。`node dist/cli.js install --project /absolute/project` 仅在指定项目中创建 Claude 的 `.mcp.json`、Codex 的 `.codex/config.toml` 和反重力的 `.agents/plugins/agentdock/`。已有不同配置时拒绝覆盖，请手动合并打印出的片段。客户端需允许项目配置并重新加载。可用 `antigravity-setup --project /absolute/project` 单独安装反重力项目插件。

**不会修改用户全局设置。** 投递到已有 Antigravity App 会话需要 App 启动 [Sidecar](https://antigravity.google/docs/sidecars/)。`node dist/cli.js antigravity-sidecar-config` 只打印清单。若已有 Sidecar，确认 Node、CLI 路径正确且 App 仍启用它。没有时由用户决定是否启用，清单位置为 `~/.gemini/config/sidecars/agentdock/sidecar.json`，全局选项 `sidecars.agentdock.enabled`。MCP、终端和 Sidecar 必须使用同一个 AGENTDOCK_HOME。不要把宿主鉴权环境复制到 Shell。

如果已有 MCP 引用相同 `dist/cli.js mcp` 命令，就不用重复安装，请重新加载所有正在运行的 AgentDock MCP。若仍看到 `agentdock_accept_and_wait`，说明宿主仍在用旧进程或缓存。协议 6 的内存凭据不迁移。Beta.1 和 Beta.2 共用协议 7 的数据库。旧项目插件的 rules 也要一并更新。卸载时只撤销本项目的配置项；不删除用户数据或停止其他进程。

### 从 Beta.1 升级

旧 Hub 不支持 T3。重载所有 AgentDock MCP 后，让受管 Hub 空闲约 100 秒。这段时间避免使用 `list`、`status` 和其他 Hub 查询，以免重置计时。新版 MCP 遇到旧 Hub 会停止续心跳。下一次操作会自动拉起新版。若使用手动启动的前台 Hub，请在任务结束后单独重启它。不要删除 socket 或数据库。

## 创建并连接 CLI 会话

本地构建 1.0.0-beta.5：先运行 `node dist/cli.js doctor` 或 `agentdock_doctor`。`versionMatch: false` 表示客户端与 Hub 不一致（旧 Hub 没有版本字段时返回 `hubVersion: null`）。此时不新建 CLI，也不把客户端查到的路径当作 Hub 结果；已有会话仍可收发、查状态。重载所有 MCP 到同一版本，等任务完成并由创建者按用户要求关闭托管 CLI。`managed: true` 时留出约 100 秒空闲，再诊断；`managed: false` 时需手动重启前台 Hub。不要删除数据库、强制结束会话或并行启动第二个 Hub。重启不恢复原 CLI 进程。

`doctor` 在版本匹配时返回 Hub 找到的可执行文件路径。`found` 只表示文件可执行，不验证登录、模型额度或 MCP 配对。每次启动重新查找，优先使用绝对 PATH 目录，补查 `~/.local/bin`、`~/.bun/bin`、`~/.npm-global/bin`、`~/.volta/bin`、Node 所在目录、Homebrew 和系统目录，不读取 Shell 配置。安装到这些位置后无需再重启新版 Hub。

- 发起端使用当前原会话的绑定。T3 中使用 `self call create_and_connect`，自动校验并绑定本窗口。其他客户端先在发起会话注册，之后使用 `agentdock_create_and_connect`，附上该会话自己的 `connectionToken`。目标不用手动注册。
- 所需官方 CLI 应能被 Hub 找到并已登录。Codex 使用 `codex app-server --listen stdio://` 独立子进程，不连接桌面 daemon；Claude Code 使用 `claude --print` 的双向 Stream JSON；Antigravity 使用 `agy` Stream JSON。`agy` 需已配置同名 `agentdock` MCP（用 `agy mcp list` 确认），并继承同一个 `AGENTDOCK_HOME`。CLI 不依赖 Sidecar。使用正常的本机登录配置，Hub 不转发宿主的 API 密钥。
- 只在用户选定、可信的项目目录创建。会话使用各 CLI 的权限与项目配置；只对配对、状态、回信及断开通知确认配置进程级工具授权，不自动批准文件修改或命令。需要交互审批的工作可能无法在后台完成。初始化也可能消耗模型额度。

创建参数示例（T3 的 `self call` 通过 stdin 传入下列 JSON，其他 MCP 调用另带本人凭据）。每批生成一个新 UUID，使用实际项目绝对路径。每个目标可选 `name`、`model`，同一种 CLI 可以多次出现。

```json
{
  "requestId": "67df7a35-c075-4f4e-8d38-67c655bb0eb7",
  "cwd": "/absolute/project",
  "targets": [{"host":"codex"}, {"host":"antigravity"}, {"host":"claude-code","name":"claude-test"}]
}
```

响应 `connections` 按输入顺序列出名称及结果。只有 `connected` 表示原生会话完成认领、初始化和连接。`starting` / `pairing` 时用原 `requestId` 查 `agentdock_status`；超过 15 秒先返回进度，初始化最长 5 分钟。`failed` / `unknown` 时先核对，不要整批重建。相同调用者、参数和请求号只返回已有记录，不重放。单个新目标仅在没有默认连接时设为默认；多个目标用返回的准确名字作为 `target`，个人状态下的 `additionalConnections` 列出附加连接。

若出现 `CLI_NOT_FOUND`、`CLI_NOT_EXECUTABLE` 或 `CLI_SPAWN_FAILED`，先检查 `doctor` 和安装、权限、解释器。只有用户同意重试且状态给出 `nextRetryAttempt` 时，原创建者才可用**原 requestId、cwd 和完整原 targets** 再调用 `create_and_connect`，增加 `retryAttempt` 字段并填入该数字。只重试确认未启动且名称仍可用的项；同一轮重复调用不会再次启动。没有该数字时不要重试、另开批次或绕过 AgentDock。

任务仍用 `send`、`request` 或 `review`。`cli_submitted` 仅表示写入原 CLI，不表示完成。任务结束不关闭会话；进程空闲时无需模型心跳。有托管 CLI 时 Hub 不因空闲退出。`pause` 暂停收件；`disconnect` 仍需用户同意和对方确认。若还需移除默认连接，请先完成断开确认再关闭。仅创建者可在用户明确要求后调用 `agentdock_close_session`（`target` 和 `userConfirmed: true`），只停止该空闲进程，不注销身份。进程退出或 Hub 重启后原绑定保留，状态为 `offline` 或 `closed`；不会自动恢复、新建替身或切换到桌面端。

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
