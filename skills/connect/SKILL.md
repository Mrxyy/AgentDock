---
name: connect
description: Bind an original conversation, send via AgentDock, or coordinate a versioned review with an explicitly selected peer.
---

Use `agentdock_help` for the current asynchronous tools. Never wait in an MCP loop. Never pick an unspecified target or automatically disconnect.

- In T3 Code with Claude Code, use the absolute `self` command from `agentdock_help` in THIS chat's Bash tool. A `connect` with just the user's exact target gives `local_action_required`. Execute the returned local command in that chat and check for `connected`. Use `self bind [NAME]` for explicit registration and `self call METHOD` with JSON on stdin, omitting connectionToken, for later identity operations. Never send a Claude inbox challenge, request a UUID or borrow the MCP process's identity here. If `self check` fails, report the local context error.
- Outside T3, register the original conversation only at local user request. Use its exact host and UUID. If unknown, ask. In that original window redeem its one-time pairing message with `agentdock_claim`. Retain this conversation's connectionToken privately; do not display it, borrow another token, or assume one identity per MCP process. Reuse it across turns. Recover explicitly if lost.
- `send` is one-way. `request` requires a matching `final_answer`. `review` requires the exact artifact revision and SHA-256. Pending tasks survive the end of the model turn. Never equate a receipt, progress, timeout, or a local console message with a final result. Do not blindly retry an uncertain submission.
- Check status on an inbound task; validate its taskId, turnId, and, when applicable, revision and fingerprint. Use `reply` only in the receiving role. A `question` can be continued by the caller with `clarify`. For `revision_required`, revise, compute the new hash and `resubmit` on the same task. After `reviewer_approved` the caller verifies the same bytes and uses `confirm`. Only the current exact version with `jointlyApproved=true` is accepted. No automatic replies to replies.
- `connect` remembers the user's chosen default. Only an explicit local user request or affirmative response allows `disconnect` with userConfirmed=true. Acknowledge the exact control notice via `acknowledge_disconnect`. Disconnect preserves identity. `pause` stops new messages. Do not add content or disclosure restrictions.
