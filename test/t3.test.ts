import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startHub, rpc } from '../src/transport.js';
import { localKey, localProof } from '../src/t3.js';
import { deliver } from '../src/adapters.js';

const cli = resolve('dist/cli.js');
const exec = promisify(execFile);
function temporary(t: TestContext) {
  const dir = mkdtempSync('/tmp/ad-t3-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Map the Claude CLI's two hard-coded socket roots into this fixture only.
// The helper still checks the real parent PID, private directory and Unix socket.
async function fixture(t: TestContext) {
  const dir = temporary(t);
  const home = join(dir, 'async-v7');
  const socket = join(dir, `${process.pid}.sock`);
  const inbox = createServer(s => { s.destroy(); assert.fail('unexpected Claude self-challenge'); });
  inbox.listen(socket); await once(inbox, 'listening'); chmodSync(socket, 0o600);
  t.after(() => { inbox.close(); });
  const preload = join(dir, 'fixture.mjs');
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    for (const key of ['lstatSync', 'realpathSync']) {
      const original = fs[key];
      fs[key] = (path, ...rest) => original(typeof path === 'string' ? path
        .replace(/^\\/tmp\\/cc-socks-\\d+/, '${dir}/absent')
        .replace(/^\\/tmp\\/cc-socks/, '${dir}') : path, ...rest);
    }
    syncBuiltinESMExports();`);
  writeFileSync(join(dir, 'claude'), `#!${process.execPath}
    if (process.argv.slice(2).join(' ') !== 'agents --json') process.exit(1);
    const row = { sessionId: process.env.CLAUDE_CODE_SESSION_ID, pid: Number(process.env.TEST_PID) };
    console.log(JSON.stringify(process.env.DUPLICATE ? [row,row] : [row]));`, { mode: 0o700 });
  const env = { PATH: dir, AGENTDOCK_HOME: dir, TEST_PID: String(process.pid),
    CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDE_CODE_MESSAGING_SOCKET: 'uds:' + socket, T3CODE_THREAD_ID: randomUUID() };
  async function run(args: string[], input?: object, override: NodeJS.ProcessEnv = {}) {
    const child = exec(process.execPath, ['--import', preload, cli, 'self', ...args], {
      env: { ...env, ...override }, timeout: 8000, encoding: 'utf8'
    });
    child.child.stdin!.on('error', () => {}).end(JSON.stringify(input));
    const { stdout } = await child;
    assert.doesNotMatch(stdout, /[a-f0-9]{64}/);
    return JSON.parse(stdout);
  }
  return { dir, home, run, env, socket };
}

test('T3 check is read-only, validates distinct IDs, unique Claude session, socket and ancestry', async t => {
  const { run, env, home, dir } = await fixture(t);
  assert.deepEqual(await run(['check']), { host: 't3', verifiedLocalContext: true, deliveryVerified: false });
  for (const override of [{ T3CODE_THREAD_ID: '' }, { CLAUDE_CODE_SESSION_ID: '' }, { T3CODE_THREAD_ID: env.CLAUDE_CODE_SESSION_ID }]) {
    await assert.rejects(run(['bind'], undefined, override), /缺少独立线程/);
  }
  await assert.rejects(run(['bind'], undefined, { DUPLICATE: '1' }), /唯一/);
  await assert.rejects(run(['bind'], undefined, { CLAUDE_CODE_MESSAGING_SOCKET: dir }), /不一致/);
  const other = createServer(); const otherPath = join(dir, '1.sock');
  other.listen(otherPath); await once(other, 'listening'); chmodSync(otherPath, 0o600);
  try {
    await assert.rejects(run(['bind'], undefined, { TEST_PID: '1', CLAUDE_CODE_MESSAGING_SOCKET: otherPath }), /不一致/);
  } finally { other.close(); }
  assert(!existsSync(home));
});

test('T3 proof, private key, identity reuse and replacement after unregister', async t => {
  const home = temporary(t);
  const key = localKey(home, true); const path = join(home, 't3-local.key');
  const hub = await startHub({ home, sender: async () => { throw new Error('unexpected send'); } });
  try {
    const threadId = randomUUID();
    const credential = (id: string) => localProof(key, threadId, `credential:${id}`);
    const input = { threadId, create: true, name: 'Local', proof: localProof(key, threadId, 'bind:Local') };
    const bind = (patch = {}) => rpc(hub.socket, 't3_local', { ...input, ...patch });
    await assert.rejects(bind({ threadId: randomUUID() }), /Invalid local/);
    await assert.rejects(bind({ name: 'Other' }), /Invalid local/);
    await assert.rejects(bind({ proof: localProof(key, threadId, 'lookup') }), /Invalid local/);
    await assert.rejects(rpc(hub.socket, 'register', { host: 't3', sessionId: threadId }), /self bind/);
    assert.deepEqual(await rpc(hub.socket, 'list', {}), []);
    const first = await bind(); assert(first.created);
    assert.equal((await bind()).agentId, first.agentId);
    const connectionToken = credential(first.agentId);
    await rpc(hub.socket, 'unregister', { connectionToken, userConfirmed: true });
    await assert.rejects(bind({ create: false, proof: localProof(key, threadId, 'lookup') }), /self bind/);
    assert.notEqual((await bind()).agentId, first.agentId);
    await assert.rejects(rpc(hub.socket, 'status', { connectionToken }), /Invalid conversation/);
    chmodSync(path, 0o644); assert.throws(() => localKey(home, true), /Unsafe/);
    const alias = join(home, 'alias'); mkdirSync(alias); symlinkSync(path, join(alias, 't3-local.key'));
    assert.throws(() => localKey(alias, true));
  } finally { await hub.close(); }
});

test('T3 shared MCP guides only, two local identities, exact connect and answer routed back across restart', async t => {
  const { dir, home, run, env } = await fixture(t);
  const messages: {host:string; sessionId:string; body:string}[] = [];
  const open = () => startHub({ home, sender: async (target, body) => {
    messages.push({ ...target, body }); return { status: target.host === 't3' ? 't3_submitted' : 'queued' };
  } });
  let hub = await open(); const mcp = new Client({ name: 't3-test', version: '1' });
  try {
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env, stderr: 'pipe' }));
    const tools = (await mcp.listTools()).tools;
    assert.equal(tools.length, 21); assert(!tools.some(tool => tool.name.includes('t3_local')));
    const diagnosis = await mcp.callTool({ name: 'agentdock_doctor', arguments: {} });
    assert.equal(JSON.parse((diagnosis.content as {text:string}[])[0]!.text).versionMatch, true);
    const guide = await mcp.callTool({ name: 'agentdock_connect', arguments: { target: 'Codex A' } });
    const hint = JSON.parse((guide.content as {text:string}[])[0]!.text);
    assert.equal(hint.status, 'local_action_required'); assert.equal(hint.connected, false);
    assert(hint.command.endsWith(`'${cli}' self connect 'Codex A'`));
    assert.deepEqual(await rpc(hub.socket, 'list', {}), []);
    await assert.rejects(rpc(hub.socket, 'connect', { target: 'Codex A' }), /connectionToken/);
    const peer = { host:'codex', sessionId:randomUUID(), name:'Codex A' };
    await rpc(hub.socket, 'register', peer);
    const pairingCode = messages.pop()!.body.match(/pairingCode="([a-f0-9]+)"/)![1];
    const { connectionToken } = await rpc(hub.socket, 'claim', { pairingCode });
    const connected = await run(['connect', peer.name]);
    assert.equal(connected.status, 'connected'); assert.match(connected.localName, /^t3-/);
    const other = { T3CODE_THREAD_ID: randomUUID(), CLAUDE_CODE_SESSION_ID: randomUUID() };
    assert.equal((await run(['bind', 'Second'], undefined, other)).name, 'Second');
    assert.equal((await run(['call', 'status'], {}, other)).connection, null);
    await assert.rejects(run(['call', 'status'], { connectionToken }), /does not accept credentials/);
    await assert.rejects(run(['call','disconnect'], { connectionId: connected.connectionId, userConfirmed:false }), /userConfirmed/);
    assert.equal(messages.length, 0);
    const task = await run(['call','request'], { message:'Question' });
    assert.equal(messages[0]!.sessionId, peer.sessionId);
    await hub.close(); hub = await open();
    const again = await run(['connect', peer.name], undefined, { CLAUDE_CODE_SESSION_ID: randomUUID() });
    assert.deepEqual(again, connected);
    const answer = { taskId:task.taskId, turnId:task.turnId, connectionToken, kind:'final_answer', message:'Answer' };
    await rpc(hub.socket, 'reply', answer);
    assert.equal(messages.length, 2); assert.equal(messages[1]!.host, 't3');
    assert.equal(messages[1]!.sessionId, env.T3CODE_THREAD_ID);
    assert(messages[1]!.body.endsWith('\nAnswer')); assert(!messages[1]!.body.includes(connectionToken));
    assert.equal((await run(['call','status'], { taskId:task.taskId })).state, 'answered');
    await assert.rejects(run(['call','status'], { taskId:task.taskId }, other), /Unknown task/);
  } finally { await mcp.close(); await hub.close(); }
});

test('pre-T3 Hub stays untouched, rejects self before creating a key or sending RPC', async t => {
  const { home, run } = await fixture(t); mkdirSync(home, { mode: 0o700 });
  let calls = 0;
  const old = http.createServer((req, res) => {
    if (req.url !== '/health') calls++;
    res.end(JSON.stringify({ service:'agentdock', protocol:7, pid:process.pid, managed:true, asyncTasks:1 }));
  });
  const path = join(home, 'hub.sock'); old.listen(path); await once(old, 'listening'); chmodSync(path, 0o600);
  try {
    await assert.rejects(run(['connect', 'Peer']), /旧版 Hub/);
    assert.equal(calls, 0); assert(!existsSync(join(home, 't3-local.key'))); assert(old.listening);
  } finally { old.close(); }
});

test('T3 sends exact stdin to existing thread once, rejects missing, wrong or failed receipts without leaking stderr', async t => {
  const dir = temporary(t); const log = join(dir, 'calls'); const exe = join(dir, 't3');
  const target = { host:'t3' as const, sessionId:randomUUID() }; const messageId = randomUUID();
  const previous = process.env.T3CODE_CLI_PATH; process.env.T3CODE_CLI_PATH = exe;
  t.after(() => { if (previous === undefined) delete process.env.T3CODE_CLI_PATH; else process.env.T3CODE_CLI_PATH = previous; });
  writeFileSync(exe, `#!${process.execPath}
    const fs = require('node:fs'); const args = process.argv.slice(2); const body = fs.readFileSync(0, 'utf8');
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args,body})+'\\n');
    if (body === 'error') { console.error('private stderr'); process.exit(1); }
    const receipt = {threadId:args[2], delivery:'started', messageId:'${messageId}'};
    if (body === 'queued') receipt.delivery = body;
    if (body === 'wrong') receipt.threadId = 'other';
    if (body === 'invalid') receipt.delivery = 'failed';
    console.log(body === 'empty' ? '{}' : JSON.stringify(receipt));`, { mode: 0o700 });
  const bodies = ['   原样\n$(false) --wait  ', 'queued', 'wrong', 'invalid', 'empty', 'error'];
  for (const [i, body] of bodies.entries()) {
    const receipt = await deliver(target, body);
    if (i < 2) assert.deepEqual(receipt, { status:'t3_submitted', hostMessageId:messageId });
    else assert.equal(receipt.status, 'unknown');
    assert(!JSON.stringify(receipt).includes('private stderr'));
  }
  const actual = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(actual, bodies.map(body => ({ args:['thread','send',target.sessionId,'-','--json'], body })));
});
