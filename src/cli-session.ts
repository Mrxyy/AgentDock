import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { id, VERSION, type CliTarget } from './protocol.js';
import type { Receipt } from './adapters.js';

export interface Session {
  ready: Promise<string>;
  readonly busy: boolean;
  submit(body: string, canSend?: () => boolean): Promise<Receipt>;
  stop(): void;
}
export type Launcher = (target: CliTarget & { name: string }, cwd: string, home: string,
  ended: (reason: string) => void, turn: (success: boolean) => void) => Session;

const tools = ['agentdock_claim', 'agentdock_status', 'agentdock_reply', 'agentdock_acknowledge_disconnect'];
const streams = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const commands = { codex: 'codex', 'claude-code': 'claude', antigravity: 'agy' };

// One private stdio stream per new CLI. No terminal scraping, shell interpolation,
// transcript persistence, resume, or use of the desktop application's sockets.
export const launchCli: Launcher = ({ host, model, name }, cwd, home, ended, turn) => {
  const server = { command: process.execPath, args: [cli, 'mcp'], env: { AGENTDOCK_HOME: home } };
  const modelArgs = model ? ['--model', model] : [];
  const claudeId = randomUUID();
  const args = host === 'codex' ? ['app-server', '--listen', 'stdio://'] : host === 'claude-code'
    ? ['--print', '--verbose', ...streams, '--session-id', claudeId, '--name', name,
        '--mcp-config', JSON.stringify({ mcpServers: { agentdock: server } }),
        '--allowedTools', tools.map(t => `mcp__agentdock__${t}`).join(','), ...modelArgs]
    : [...streams, '--settings', JSON.stringify({ permissions: { allow: tools.map(t => `mcp(agentdock/${t})`) } }), ...modelArgs];
  const env: NodeJS.ProcessEnv = { AGENTDOCK_HOME: home };
  for (const k of ['PATH','HOME','TMPDIR','LANG','LC_ALL','CODEX_HOME']) if (process.env[k]) env[k] = process.env[k];
  // Only resolve host binaries from absolute search paths, never from the target project.
  env.PATH = (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter(p => p.startsWith('/')).join(':');
  if (!env.PATH) throw new Error('No absolute CLI search path');
  const child = spawn(commands[host], args, { cwd, env, stdio: ['pipe','pipe','ignore'] });
  let resolve!: (sid: string) => void, reject!: (error: Error) => void;
  const ready = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  let sid = '', stopped = false, busy = false, seq = 0, activeTurn = '';
  let release: (() => void) | undefined;
  let idle = Promise.resolve();
  function stop(reason: string) {
    if (stopped) return;
    stopped = true;
    reject(new Error(reason)); release?.();
    child.stdin.destroy(); child.stdout.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill();
    ended(reason);
  }
  function bind(value: unknown) {
    const next = id.parse(value);
    if (sid && sid !== next) throw new Error('Changed CLI identity');
    sid = next; resolve(sid);
  }
  function complete(success: boolean) {
    if (!busy || stopped) return;
    busy = false; activeTurn = ''; release?.(); turn(success);
  }
  const fail = () => stop('CLI stream failed; check login, model and MCP configuration');
  child.on('error', () => stop('Cannot start ' + commands[host] + '; check installation and PATH'));
  child.once('exit', () => stop('CLI exited; no automatic resume'));
  child.stdout.once('end', () => stop('CLI stream closed'));
  child.stdin.on('error', fail); child.stdout.on('error', fail);
  const write = (payload: object) => new Promise<void>((yes, no) => {
    child.stdin.write(JSON.stringify(payload) + '\n', err => err ? no(err) : yes());
  });
  const rpc = (method: string, params: object) => write({ id: ++seq, method, params });
  async function codex(m: any) {
    if (m.method && m.id != null) {
      // No unattended approval for host actions. Never fabricate an approval response.
      await write({ id: m.id, error: { code: -32601, message: 'Interactive approval unavailable in managed CLI' } });
    } else if (m.id != null) {
      if (m.error || m.id !== seq) return stop('Codex rejected CLI operation or returned an unexpected response');
      if (m.id === 1) {
        await write({ method: 'initialized' });
        await rpc('thread/start', { cwd, model, ephemeral: false, config: { mcp_servers: { agentdock: {
          ...server, enabled: true, tools: Object.fromEntries(tools.map(t => [t, { approval_mode: 'approve' }]))
        } } } });
      } else if (m.id === 2) {
        const t = m.result.thread;
        if (t.turns.length || realpathSync(t.cwd) !== cwd) return stop('Expected an empty Codex thread in requested directory');
        sid = id.parse(t.id);
        await rpc('thread/name/set', { threadId: sid, name });
      } else if (m.id === 3) bind(sid);
      else activeTurn = m.result.turn.id;
    } else if (m.method === 'turn/completed' && m.params.threadId === sid && m.params.turn.id === activeTurn) {
      complete(m.params.turn.status === 'completed');
    }
  }
  createInterface({ input: child.stdout }).on('line', line => {
    if (stopped || !line.trim()) return;
    try {
      const m = JSON.parse(line);
      if (host === 'codex') { void codex(m).catch(fail); return; }
      if (host === 'claude-code') {
        if (m.session_id && m.session_id !== sid) return stop('Claude session ID mismatch');
        if (m.type === 'result') complete(m.session_id === sid && !m.is_error && m.subtype === 'success');
      } else {
        if (m.event === 'init') {
          if (realpathSync(m.init.cwd) !== cwd) return stop('Antigravity project mismatch');
          bind(m.conversation_id);
        }
        for (const value of [m.conversation_id, m.step_update?.conversation_id, m.result?.conversation_id]) {
          if (value && value !== sid) return stop('Antigravity session ID mismatch');
        }
        if (m.event === 'result') complete(m.result.conversation_id === sid && m.result.status === 'SUCCESS');
      }
    } catch { fail(); }
  });
  child.once('spawn', () => {
    if (host === 'claude-code') bind(claudeId);
    if (host === 'codex') void rpc('initialize', { clientInfo: { name: 'agentdock', title: 'AgentDock', version: VERSION } }).catch(fail);
  });
  return {
    ready, get busy() { return busy; }, stop: () => stop('Stopped'),
    // The Hub serializes submit calls per address. A write receipt is NOT a model answer.
    async submit(body, canSend) {
      await idle;
      if (stopped || !sid || (canSend && !canSend())) return { status: 'not_sent' };
      busy = true; idle = new Promise<void>(yes => { release = yes; });
      try {
        if (host === 'codex') await rpc('turn/start', { threadId: sid, input: [{ type: 'text', text: body, text_elements: [] }] });
        else if (host === 'claude-code') await write({ type: 'user', session_id: sid, message: { role: 'user', content: body }, parent_tool_use_id: null });
        else await write({ event: 'user', message: { content: body } });
        return { status: 'cli_submitted' };
      } catch { fail(); return { status: 'unknown' }; }
    }
  };
};
