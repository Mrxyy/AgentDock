import { execFile } from 'node:child_process';
import { resolveCli } from './cli-discovery.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const session = z.object({ sessionId: z.string().uuid(), pid: z.number().int().positive(), name: z.string().nullish() });
const roots = () => ['/tmp/cc-socks', `/tmp/cc-socks-${process.getuid?.()}`];
const pathsFor = (pid: number) => roots().map(root => join(root, `${pid}.sock`));

// Only resolve an explicitly selected live local session. Never resume, pick the
// sole available window, or probe other processes for their environment/token.
export function resolveClaudeTarget(target: string, rows: unknown) {
  if (!Array.isArray(rows)) throw new Error('无法识别 claude agents --json 的结果。');
  const matches = rows.flatMap(row => {
    const result = session.safeParse(row);
    if (!result.success) return [];
    const { sessionId, pid, name } = result.data;
    const paths = pathsFor(pid);
    if (target.startsWith('uds:')) {
      const path = paths.find(p => target === `uds:${p}` || target === `uds:/private${p}`);
      return path ? [{ sessionId, paths: [path] }] : [];
    }
    return target === sessionId || (name && target === `name:${name}`) ? [{ sessionId, paths }] : [];
  });
  if (matches.length !== 1) throw new Error(matches.length
    ? '多个 Claude Code 窗口使用该标识，请指定唯一会话 UUID。未发送。'
    : '找不到对应的运行中 Claude Code 会话。请在目标窗口用 /status 核对 Peer address 或会话 UUID。未发送。');
  return matches[0]!;
}

export function privateInbox(paths: string[]) {
  const found = paths.filter(path => {
    const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (!dir?.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) return false;
    const entry = lstatSync(path, { throwIfNoEntry: false });
    return entry?.isSocket() && entry.uid === process.getuid?.() && !(entry.mode & 0o077);
  });
  if (found.length !== 1) throw new Error('无法确认唯一的本机私有收件地址。请检查 /status 的 Peer address。未发送。');
  return found[0]!;
}

// Claude Code 2.1.337 local inbox framing. One JSON line, even for multiline
// text. This is a one-way message, without a reply address or auth tokens.
export function claudeFrame(sessionId: string, message: string) {
  if (!message.trim() || message.length > 24000) throw new Error('消息不能为空或超过 24000 字符。');
  return JSON.stringify({
    msgV: 1, msg_id: randomUUID(), type: 'user', priority: 'next', session_id: sessionId,
    message: { role: 'user', content: message.startsWith('[AgentDock] ') ? message : `[AgentDock] ${message}` },
  }) + '\n';
}

export async function claudeSessions() {
  if (!process.getuid) throw new Error('仅支持 macOS / Linux 本地 Claude Code。');
  let rows: unknown;
  try {
    const { executable, PATH } = resolveCli('claude-code');
    const { stdout } = await run(executable, ['agents', '--json'], { timeout: 10000, env: { ...process.env, PATH } });
    rows = JSON.parse(stdout);
  } catch { throw new Error('无法获取 claude agents --json，请检查 Claude Code CLI 版本和 PATH。未发送。'); }
  return rows;
}

export async function sendToClaude(target: string, message: string) {
  const { sessionId, paths } = resolveClaudeTarget(target, await claudeSessions());
  const frame = claudeFrame(sessionId, message);
  const path = privateInbox(paths);
  await new Promise<void>((resolve, reject) => {
    const peer = createConnection(path);
    peer.setTimeout(5000, () => peer.destroy(new Error('投递超时，结果未知，请勿自动重发。')));
    peer.once('error', reject);
    peer.once('connect', () => peer.end(frame, () => { peer.destroy(); resolve(); }));
  });
  return { status: 'written_to_claude_inbox', sessionId, deliveryVerified: false };
}
