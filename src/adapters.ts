import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstatSync } from 'node:fs';
import { sendToAntigravity, sidecarSocket } from './antigravity-relay.js';
import { claudeSessions, privateInbox, resolveClaudeTarget, sendToClaude } from './claude-send.js';
import { sendToT3 } from './t3.js';
import { resolveCli } from './cli-discovery.js';
import type { Address } from './protocol.js';

const run = promisify(execFile);
export type Receipt = { status: 'cli_submitted' | 'queued' | 't3_submitted' | 'written_to_claude_inbox' | 'agentapi_exited_ok' | 'not_sent' | 'unknown'; hostMessageId?: string; detail?: string };
export type Sender = (target: Address, body: string) => Promise<Receipt>;
export type Presence = 'online' | 'busy' | 'offline' | 'unknown';

export const deliver: Sender = async ({ host, sessionId }, body) => {
  if (!body.trim() || body.length > 24000 || body.includes('\0')) return { status: 'not_sent', detail: '消息含元数据须为 1–24000 字符。' };
  try {
    if (host === 'antigravity') {
      await sendToAntigravity(sessionId, body);
      return { status: 'agentapi_exited_ok' };
    }
    if (host === 'claude-code') {
      await sendToClaude(sessionId, body);
      return { status: 'written_to_claude_inbox' };
    }
    if (host === 't3') {
      const hostMessageId = await sendToT3(sessionId, body);
      return { status: 't3_submitted', hostMessageId };
    }
    if (host !== 'codex') throw new Error('Unsupported host');
    const { executable, PATH } = resolveCli('codex');
    const { stdout, stderr } = await run(executable, ['queue', '--thread', sessionId, '--message', body], { timeout: 15000, env: { ...process.env, PATH } });
    const match = /Queued message ([\da-f-]+) for thread ([\da-f-]+)\b/i.exec(`${stdout}\n${stderr}`);
    if (match?.[2]?.toLowerCase() === sessionId) return { status: 'queued', hostMessageId: match[1] };
  } catch (error) {
    // Never surface execFile errors: they contain the entire argv and host stderr.
    const code = (error as NodeJS.ErrnoException).code;
    const msg = error instanceof Error ? error.message : '';
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ECONNREFUSED' || (host !== 'codex' && /未发送|Sidecar 未连接|无法确认唯一|无法识别 claude/.test(msg))) {
      return { status: 'not_sent', detail: `${host} 客户端、原会话或投递组件不可达。` };
    }
  }
  return { status: 'unknown', detail: '没有可靠的投递回执，请核对原窗口，勿自动重发。' };
};

// One host query per tick, never a probe message. A running CLI/Sidecar does
// not establish that a specific Codex thread or Antigravity window is online.
export async function probe(targets: Address[]) {
  const result = new Map<string, Presence>();
  let rows: unknown;
  if (targets.some(t => t.host === 'claude-code')) rows = await claudeSessions().catch(() => undefined);
  for (const { host, sessionId } of targets) {
    let state: Presence = 'unknown';
    if (host === 'claude-code' && Array.isArray(rows)) {
      const matches = rows.filter(r => r?.sessionId === sessionId);
      if (matches.length === 0) state = 'offline';
      else if (matches.length === 1) {
        try {
          privateInbox(resolveClaudeTarget(sessionId, matches).paths);
          state = ['busy', 'running', 'working'].includes(matches[0].status) ? 'busy' : 'online';
        } catch { state = 'unknown'; }
      }
    } else if (host === 'antigravity') {
      try { if (!lstatSync(sidecarSocket(), { throwIfNoEntry: false })?.isSocket()) state = 'offline'; }
      catch { state = 'unknown'; }
    }
    result.set(`${host}:${sessionId}`, state);
  }
  return result;
}
