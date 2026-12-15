import { execFile, execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { claudeSessions, privateInbox, resolveClaudeTarget } from './claude-send.js';
import { id } from './protocol.js';

// Only the per-turn Shell sees the original thread context. A shared MCP server
// or persistent Hub must never choose its caller from its own process.env.
function ancestor(pid: number) {
  let parent = process.ppid;
  for (let i = 0; i < 12 && parent > 1; i++) {
    if (parent === pid) return true;
    parent = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(parent)],
      { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  }
  return false;
}

export async function currentT3Thread() {
  const thread = id.safeParse(process.env.T3CODE_THREAD_ID);
  const session = id.safeParse(process.env.CLAUDE_CODE_SESSION_ID);
  const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET?.replace(/^uds:/, '');
  if (!thread.success || !session.success || !socket || thread.data === session.data) {
    throw new Error('请在目标 T3 Claude Code 原窗口的 Bash 工具中执行，缺少独立线程或会话信息。');
  }
  const rows = await claudeSessions();
  const owners = Array.isArray(rows) ? rows.filter(row => row?.sessionId === session.data) : [];
  if (owners.length !== 1) throw new Error('无法确认唯一的当前 Claude 会话，未绑定。');
  const target = resolveClaudeTarget(session.data, owners);
  const path = privateInbox(target.paths);
  if (realpathSync(path) !== realpathSync(socket) || !ancestor(owners[0].pid)) {
    throw new Error('当前 Claude 进程、会话和私有收件地址不一致，未绑定。');
  }
  return thread.data;
}

// Same-user local trust boundary. A public thread UUID is not a bearer token.
// This key is private to the installation, never supplied to an MCP tool or a model.
export function localKey(dir: string, create = false) {
  const path = join(dir, 't3-local.key');
  if (create) {
    try { writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size !== 32 || (stat.mode & 0o077)) throw new Error('Unsafe local binding key');
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('Incomplete local binding key');
    return key;
  } finally { closeSync(fd); }
}

export function localProof(key: Buffer, threadId: string, scope: string) {
  return createHmac('sha256', key).update(JSON.stringify(['t3', threadId, scope])).digest('hex');
}

function t3Executable() {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  if (process.env.HOME) dirs.push(join(process.env.HOME, '.local/bin'), join(process.env.HOME, '.t3/bin'));
  return dirs.map(dir => join(dir, 't3')).find(path => existsSync(path)) ?? 't3';
}

// T3's thread UUID is not a Claude session UUID. Send only to the existing
// thread, with the payload on stdin, without --wait, start, resume or retries.
export function sendToT3(threadId: string, body: string) {
  // A Hub started by another desktop client may have a minimal PATH.
  const cli = process.env.T3CODE_CLI_PATH || t3Executable();
  if (cli !== 't3' && !isAbsolute(cli)) throw new Error('Invalid T3 CLI path');
  const target = id.parse(threadId);
  return new Promise<string>((resolve, reject) => {
    const child = execFile(cli, ['thread', 'send', target, '-', '--json'], { timeout: 15000 }, (err, stdout) => {
      if (err) return reject(Object.assign(new Error('T3 submission failed'), { code: err.code }));
      try {
        const result = JSON.parse(stdout);
        // T3 v0.1.13 uses queue mode. An unrelated or incomplete JSON response
        // must not be recorded as a successful submission.
        if (result?.threadId !== target || !['started', 'queued'].includes(result.delivery) ||
            typeof result.messageId !== 'string' || !result.messageId.trim() ||
            result.error || result.success === false || result.ok === false) throw new Error();
        resolve(result.messageId);
      } catch { reject(new Error('T3 did not confirm submission')); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(body);
  });
}
