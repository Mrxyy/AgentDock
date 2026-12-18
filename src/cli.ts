#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { currentT3Thread, localKey, localProof } from './t3.js';
import { descriptions, id, instructions, schemas, name, VERSION, type Method } from './protocol.js';
import { ensureHub, hubHealth } from './hub-process.js';
import { runtimePaths } from './paths.js';
import { configs, install } from './install.js';
import { installAntigravityPlugin } from './antigravity-plugin.js';
import { sidecarManifest, startRelay } from './antigravity-relay.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const output = (value: unknown) => console.log(JSON.stringify(value));
const usage = `AgentDock ${VERSION} · async original-session messaging
  agentdock install [--project DIR]   Print snippets or create missing project configs
  agentdock mcp                        Start MCP; automatically manages local Hub
  agentdock doctor                     Check Hub version and CLI discovery without starting sessions
  agentdock self check | self bind [NAME] | self connect NAME  From T3 Claude Code Bash only
  agentdock self call METHOD            Same JSON on stdin, no credential needed
  agentdock self call create_and_connect  JSON: requestId, absolute cwd, targets [{host,name?,model?}]
  agentdock register HOST UUID [NAME]  Pair with that original window
  agentdock list | status NAME | status --message UUID
  agentdock send NAME MESSAGE          One-way Shell message
  agentdock send --host HOST --session UUID MESSAGE
  agentdock sha256 FILE                Fingerprint an exact review artifact
  agentdock call METHOD                Read JSON on stdin (same fields as MCP)
  agentdock antigravity-sidecar-config | antigravity-sidecar | antigravity-setup --project DIR
  agentdock claude-send UUID|uds:ADDRESS|name:NAME MESSAGE
  agentdock hub                        Foreground debugging only
HOST = codex | claude-code | antigravity | t3 (send only, bind via self). No resume, automatic replay, or blocking model wait.`;

async function transport(needsT3: boolean, signal?: AbortSignal) {
  const paths = runtimePaths();
  const health = await ensureHub(paths, cli);
  if (needsT3 && health.t3Local !== true) {
    throw new Error('当前仍是旧版 Hub。请重新加载所有 AgentDock MCP，等受管 Hub 空闲约 100 秒后再连接。未发送。');
  }
  signal?.throwIfAborted();
  const { rpc } = await import('./transport.js');
  const mismatch = health.version !== VERSION;
  const nextAction = health.managed
    ? 'Reload all AgentDock MCP clients at the same version. Preserve live sessions; after their owners finish and close them, allow 100 idle seconds before doctor.'
    : 'Manual Hub: preserve live sessions. After their owners finish and close them, restart the Hub with the matching version.';
  return { dir: paths.dir, call: async (method: string, input: unknown) => {
    if (method === 'doctor') {
      schemas.doctor.parse(input);
      const report = mismatch ? { cli: null, nextAction } : await rpc(paths.socket, method, input, signal);
      return { clientVersion: VERSION, hubVersion: health.version ?? null, managed: health.managed, busy: health.busy ?? null,
        versionMatch: !mismatch, ...report };
    }
    if (method === 'create_and_connect' && mismatch) {
      throw new Error(`HUB_VERSION_MISMATCH: client ${VERSION}, Hub ${health.version ?? 'unversioned'}. No CLI started. ${nextAction}`);
    }
    if (!health.managedCli && (method === 'create_and_connect' || method === 'close_session' || (method === 'status' && (input as any)?.requestId))) {
      throw new Error('Upgrade AgentDock Hub: reload all MCP clients, then allow the old managed Hub 100 idle seconds. No CLI started.');
    }
    return rpc(paths.socket, method, input, signal);
  } };
}

async function invoke(method: string, input: unknown, signal?: AbortSignal) {
  if (method === 'register' && (input as {host?: string})?.host === 't3') {
    throw new Error('Use self bind in the original T3 Claude Code window');
  }
  const needsT3 = method === 'direct' && (input as {address?: {host?: string}})?.address?.host === 't3';
  return (await transport(needsT3, signal)).call(method, input);
}

function readInput() {
  try {
    const value = JSON.parse(readFileSync(0, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Do not copy stdin into an error. */ }
  throw new Error('Expected a JSON object on stdin');
}

function isSelfMethod(method: string): method is Method {
  return Object.hasOwn(schemas, method) && 'connectionToken' in schemas[method as Method].shape;
}

async function self(args: string[]) {
  const [op, arg] = args;
  if (args.length > 2) throw new Error(usage);
  const threadId = await currentT3Thread();
  if (op === 'check' && !arg) return { host: 't3', verifiedLocalContext: true, deliveryVerified: false };
  let method: Method | 'bind';
  let payload: Record<string, unknown>;
  if (op === 'connect' && arg) {
    method = 'connect'; payload = { target: name.parse(arg) };
  } else if (op === 'call' && arg && isSelfMethod(arg)) {
    method = arg; payload = readInput();
    if (Object.hasOwn(payload, 'connectionToken')) throw new Error('self call does not accept credentials');
    // Validate before auto-binding the current T3 conversation.
    if (method === 'create_and_connect') payload = schemas.create_and_connect.omit({ connectionToken: true }).parse(payload);
    if (method === 'connect') payload = schemas.connect.omit({ connectionToken: true }).parse(payload);
  } else if (op === 'bind') {
    method = 'bind'; payload = {};
  } else throw new Error(usage);
  const requested = op === 'bind' && arg ? name.parse(arg) : undefined;
  const hub = await transport(true);
  const create = method === 'bind' || method === 'connect' || method === 'create_and_connect';
  const key = localKey(hub.dir, create);
  const proof = localProof(key, threadId, create ? `bind:${requested ?? ''}` : 'lookup');
  const binding = await hub.call('t3_local', { threadId, name: requested, create, proof });
  if (method === 'bind') return { host: 't3', name: binding.name, created: binding.created };
  const connectionToken = localProof(key, threadId, `credential:${binding.agentId}`);
  const result = await hub.call(method, { ...payload, connectionToken });
  return { ...result, localName: binding.name };
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const homeEnv = process.env.AGENTDOCK_HOME ? `AGENTDOCK_HOME=${quote(process.env.AGENTDOCK_HOME)} ` : '';
const localCommand = `${homeEnv}${quote(process.execPath)} ${quote(cli)} self`;
const guide = `${instructions}
T3 Claude Code only: run ${localCommand} check in THIS chat's Bash tool. If verified, run ${localCommand} connect 'EXACT_TARGET' on user connect; it binds locally and reuses the T3 identity. For new CLI sessions use ${localCommand} call create_and_connect with requestId, absolute cwd and targets via stdin; this binds locally. For registration use ${localCommand} bind [NAME]. For subsequent JSON operations use ${localCommand} call METHOD (stdin JSON without connectionToken). Do not ask for UUID, call register, or wait for a self-pairing message in T3. No credentials in the response. If check fails do not guess an identity.`;

async function mcp() {
  const paths = runtimePaths();
  const health = await ensureHub(paths, cli);
  const server = new McpServer({ name: 'agentdock', version: VERSION }, { instructions: guide });
  for (const method of Object.keys(schemas) as Method[]) {
    const inputSchema = method === 'connect' ? schemas.connect.partial({ connectionToken: true }) : schemas[method];
    server.registerTool(`agentdock_${method}`, { inputSchema, description: descriptions[method] },
      async (input: unknown, extra: RequestHandlerExtra<any, any>) => {
        try {
          if (method === 'connect' && !('connectionToken' in (input as object))) {
            const target = name.parse((input as {target:string}).target);
            const local = { status: 'local_action_required', connected: false,
              nextAction: 'For T3 Claude Code run this command via Bash in the current chat. Do not ask the user to copy a UUID or a token. Otherwise use your bound credential.',
              command: `${localCommand} connect ${quote(target)}` };
            return { content: [{ type: 'text' as const, text: JSON.stringify(local) }] };
          }
          const value = await invoke(method, input, extra.signal);
          if (method === 'help') value.instructions = guide;
          const failed = ['not_sent', 'unknown'].includes(value?.receipt?.status);
          return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], ...(failed ? { isError: true } : {}) };
        } catch (err) {
          return { isError: true, content: [{ type: 'text' as const, text: err instanceof Error ? err.message : 'Operation failed' }] };
        }
      });
  }
  server.registerPrompt('agentdock-connect', { description: 'Bind or connect the current original conversation' }, async () => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text: guide } }]
  }));
  // Don't keep an older managed Hub alive during an upgrade. Live sessions still pin it.
  if (!health.managedCli || health.t3Local !== true || health.version !== VERSION) return server.connect(new StdioServerTransport());
  const timer = setInterval(() => {
    void hubHealth(paths.socket).then(h => { if (!h.managedCli || h.t3Local !== true || h.version !== VERSION) clearInterval(timer); }).catch(() => {});
  }, 30000);
  timer.unref();
  server.server.onclose = () => clearInterval(timer);
  await server.connect(new StdioServerTransport());
}

async function main() {
  process.umask(0o077);
  const [cmd, ...args] = process.argv.slice(2);
  const [a, b, c, d, e] = args;
  if (!cmd || ['help', '-h', '--help'].includes(cmd)) return console.log(usage);
  if (cmd === 'mcp' && !args.length) return mcp();
  if (cmd === 'hub' && (!args.length || (a === '--managed' && args.length === 1))) {
    const { startHub } = await import('./transport.js');
    const home = a ? process.env.AGENTDOCK_HUB_DIR : runtimePaths().dir;
    if (!home) throw new Error('Missing managed runtime');
    const hub = await startHub({ home, idleTimeoutMs: a ? 90000 : undefined });
    if (!a) console.error(`AgentDock Hub listening on ${hub.socket}`);
    const stop = () => void hub.close().catch(() => { process.exitCode = 1; });
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    return hub.closed;
  }
  if (cmd === 'install' && !args.length) return output(configs(cli));
  if (cmd === 'install' && a === '--project' && b && args.length === 2) return output(await install(b, cli));
  if (cmd === 'antigravity-sidecar-config' && !args.length) return output(sidecarManifest(cli));
  if (cmd === 'antigravity-setup' && a === '--project' && b && args.length === 2) return output(await installAntigravityPlugin(b, cli, process.env.AGENTDOCK_HOME));
  if (cmd === 'antigravity-sidecar' && !args.length) {
    const server = await startRelay();
    const stop = () => server.close();
    process.once('SIGINT', stop); process.once('SIGTERM', stop); return;
  }
  if (cmd === 'sha256' && a && args.length === 1) return console.log(createHash('sha256').update(readFileSync(a)).digest('hex'));
  let result;
  if (cmd === 'self') result = await self(args);
  else if ((cmd === 'list' || cmd === 'doctor') && !args.length) result = await invoke(cmd, {});
  else if (cmd === 'status' && args.length === 1) result = await invoke('status', { target: a });
  else if (cmd === 'status' && a === '--message' && args.length === 2) result = await invoke('status', { messageId: b });
  else if (cmd === 'register' && [2, 3].includes(args.length)) result = await invoke('register', { host: a, sessionId: b, name: c });
  else if (cmd === 'call' && a && Object.hasOwn(schemas, a) && args.length === 1) {
    result = await invoke(a, readInput());
  } else if (cmd === 'send' && a === '--host' && c === '--session' && args.length === 5) {
    result = await invoke('direct', { address: { host: b, sessionId: d }, payload: { message: e } });
  } else if (cmd === 'send' && args.length === 2 && !id.safeParse(a).success) {
    result = await invoke('send', { target: a, message: b });
  } else if ((cmd === 'send' || cmd === 'claude-send') && a && args.length === 2) {
    // Compatibility for the original direct Shell commands. The Hub still enforces pause.
    let sessionId = a;
    if (cmd === 'claude-send' && !id.safeParse(a).success) {
      const { resolveClaudeTarget, claudeSessions } = await import('./claude-send.js');
      sessionId = resolveClaudeTarget(a, await claudeSessions()).sessionId;
    }
    const host = cmd === 'send' ? 'antigravity' : 'claude-code';
    result = await invoke('direct', { address: { host, sessionId }, payload: { message: b } });
    if (result.receipt.status === 'not_sent' && cmd === 'send') throw new Error('Sidecar 未连接、会话暂停或组件不可用，未发送。');
    if (!['not_sent', 'unknown'].includes(result.receipt.status)) return output({ status: result.receipt.status, ...(cmd === 'send' ? { conversationId: a } : { sessionId }), deliveryVerified: false });
  } else throw new Error(usage);
  output(result);
  if (['unknown', 'not_sent'].includes(result?.receipt?.status)) process.exitCode = 1;
}
main().catch(err => { console.error(err instanceof Error ? err.message : 'AgentDock failed'); process.exitCode = 1; });
