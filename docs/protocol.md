# AgentDock 异步协议参考

[返回使用指南](../README.md) · [安装和升级](DELIVERY.md) · [验证记录](verification-async.md)

## 协作协议

下表省略 `agentdock_` 前缀。绑定后，除公共查询和单向 Shell 消息外，调用都带本会话的 `connectionToken`。T3 通过 `self call` 在本地自动补齐凭据。`agentdock_help` 可查看规则。

| 操作 | 何时结束 |
|---|---|
| `send(target,message)` | 返回原生接口的提交回执，不要求模型回信。未带凭据时来源为 Shell。 |
| `request(target,message)` | 立即返回 `taskId`、`turnId` 和待答复状态。只有接收方 `reply(kind=final_answer)` 才把请求记为 `answered`。 |
| `review(target,revision,fingerprint,message)` | 建立待复核任务。收到修改意见、进度、普通答复都不等于验收。 |
| `reply(taskId,turnId,kind,message,...)` | 收件方使用。`processing/progress` 只更新任务状态，不保存正文或唤醒对方。`question` 需要发起人补充，`failed` 结束本次任务但不算通过。复核的每条答复都必须带相同版本和指纹。 |
| `clarify(taskId,turnId,message)` | B 答复 A 的追问，沿用原任务，换新轮次。等待本地用户不关闭连接。 |
| `resubmit(taskId,turnId,revision,fingerprint,message)` | 要求修改时，或 A 确认后 B 发现内容变化时，B 提交新版本和新指纹。原 `turnId` 失效。 |
| `confirm(taskId,turnId,revision,fingerprint)` | A 显式 `approved` 后，B 再核对同一份内容才能确认。只有 `state=approved` 且 `jointlyApproved=true` 才是联合通过。 |
| `status` | 传 `taskId` 查看状态和最近 30 条投递记录；传 `messageId` 查看单条回执；仅带凭据查看自己的身份、默认连接、待确认断开和最近 30 个任务。 |

**复核示例**：B 提交 v7 → A 回复 `revision_required` → B 修复并 `resubmit` v7.1 → A 独立检查后回复 `approved` → 状态为 `reviewer_approved` → B 再核对并 `confirm` → `approved`。若仍有问题继续 `revision_required`，明确否决用 `rejected`。未经确认的草稿和旧轮次回复都不能完成验收。`node dist/cli.js sha256 文件路径` 可计算文件指纹；多文件先固定一份清单。Hub 校验双方提交的 SHA-256 声明，不代读文件，也无法强制宿主模型不在聊天里自行宣称完成。

**投递与业务结果分开**：`submitted` 是 Hub 已记录，`queued` 是 Codex 确认入队，`t3_submitted` 是 T3 CLI 对指定线程返回已启动或已排队，`written_to_claude_inbox` 是写入本机收件地址，`agentapi_exited_ok` 是反重力命令正常退出。均非实际输出证明。`not_sent` 表示未发送，`unknown` 表示结果未知。即使 A 已经给出最终答复，B 也可能未收到，查该事件回执再判断。AgentDock 不抓取模型输出；对方必须显式回信。消息正文不写入 AgentDock 数据库，投递失败或离线后不自动重放。

## 身份、连接和恢复

- `connect(target)` 仅记住 B 的默认协作对象。临时点名其他人不会切换默认关系。只有本地用户明确要求或明确同意，B 才能 `disconnect(connectionId,userConfirmed=true)`。发送「我要断开」通知后，A 用 `acknowledge_disconnect(connectionId,noticeId)` 确认才解除。`userConfirmed` 是调用方声明，不是独立的人类认证。协议不从普通正文解释控制指令。
- `pause` 停收新的业务消息，`enable` 恢复，`unregister(userConfirmed=true)` 取消未完成任务、删除身份和关系。断开默认连接不会删除身份，不会自动中止独立任务。
- Hub 运行时每 30 秒检查可达性，不发测试消息，不调用模型。Claude Code 可查询活动 UUID 和本机收件地址。Codex 和 T3 无可靠在线证据时显示 `unknown`；反重力 Sidecar 不存在时为 `offline`，存在不代表目标已上线。无 MCP 活动和在途投递时 Hub 可空闲退出，下一次操作自动启动。
- 需要安全重试时，首次提交就指定 UUID `messageId`，原样重复只查原状态，不能换正文或发件人。相同正文的两次新指令有独立编号。原生投递按目标排队，不承诺宿主执行顺序。崩溃时在途消息改记 `unknown`，不自动补发。
- `AGENTDOCK_HOME` 默认 `~/.agentdock`，新协议数据在 `async-v7/registry.db`，私有目录 700，socket 和数据库 600。仅供同一系统用户。AgentDock 不额外审查主题或修改宿主权限。原生正文含来源/任务头上限 24,000 字符，RPC 上限 64 KiB。部分命令行参数和宿主聊天历史可能保留消息，请勿发送秘密。

## 开发验证

```sh
npm run typecheck
npm test
npm run release:local
```

测试使用临时目录、模拟宿主或注入的收件端。真实客户端验收范围见[验证记录](verification-async.md)。
