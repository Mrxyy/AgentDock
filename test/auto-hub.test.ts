import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync, chmodSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hubHealth, ensureHub } from '../src/hub-process.js';
import { rpc } from '../src/transport.js';

test('new MCPs cold-start ONLY protocol 7, ignore a live old Hub, and expose no old tools', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(realpathSync('/tmp'), 'ad-only-'));
  let oldRequests = 0;
  const oldHub = http.createServer((_req, res) => { oldRequests++; res.end(JSON.stringify({ service: 'agentdock', protocol: 2, pid: process.pid, managed: false })); });
  await new Promise<void>((resolve, reject) => { oldHub.once('error', reject); oldHub.listen(join(dir, 'hub.sock'), resolve); });
  writeFileSync(join(dir, 'hub.db'), 'OLD_STATE_DO_NOT_TOUCH');
  const clients: Client[] = [];
  const socket = join(dir, 'async-v7', 'hub.sock');
  let pid: number | undefined;
  try {
    await Promise.all([0, 1].map(async i => {
      const client = new Client({ name: `only-${i}`, version: '1' }); clients[i] = client;
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'mcp'], env: { ...process.env as Record<string, string>, AGENTDOCK_HOME: dir }, stderr: 'pipe' }));
    }));
    const health = await hubHealth(socket); pid = health.pid;
    assert.equal(health.protocol, 7); assert(health.managed); assert.notEqual(pid, process.pid);
    const tools = (await clients[0]!.listTools()).tools.map(t => t.name).sort();
    assert(tools.includes('agentdock_register') && tools.includes('agentdock_request') && tools.includes('agentdock_confirm'));
    assert(!tools.some(name => name.includes('_wait') || name.includes('interactive')));
    const help = await clients[0]!.callTool({ name: 'agentdock_help', arguments: {} });
    assert(!help.isError, JSON.stringify(help));
    assert.equal(JSON.parse((help.content as any)[0].text).mode, 'async');
    assert.deepEqual(await rpc(socket, 'list', {}), []);
    assert.equal((await hubHealth(socket)).pid, pid);
    await assert.rejects(rpc(socket, 'interactive_register', {}), /Unknown asynchronous method/);
    assert.equal(oldRequests, 0, 'No health check, RPC, restart, or shutdown sent to old Hub');
    assert(oldHub.listening); assert.equal(readFileSync(join(dir, 'hub.db'), 'utf8'), 'OLD_STATE_DO_NOT_TOUCH');
    assert(readdirSync(join(dir, 'async-v7')).includes('registry.db'));
    assert(!existsSync(join(dir, 'interactive-v6')));
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    if (!pid) try { pid = (await hubHealth(socket)).pid; } catch {}
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      const deadline = Date.now() + 5000;
      while (existsSync(socket) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    }
    await new Promise<void>(resolve => oldHub.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent startup recovers a SIGKILL-orphaned private socket and dead-owner lock', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(realpathSync('/tmp'), 'ad-crash-'));
  const socket = join(dir, 'hub.sock');
  const orphan = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1],()=>process.stdout.write("ready"))', socket], { stdio: ['ignore', 'pipe', 'pipe'] });
  let pid: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => { orphan.stdout!.once('data', () => resolve()); orphan.once('error', reject); orphan.once('exit', code => { if (code) reject(new Error(`fixture exit ${code}`)); }); });
    chmodSync(socket, 0o600);
    const killed = new Promise<void>(resolve => orphan.once('exit', () => resolve()));
    orphan.kill('SIGKILL'); await killed;
    assert(existsSync(socket), 'SIGKILL leaves actual Unix socket inode');
    writeFileSync(join(dir, 'hub-start.lock'), JSON.stringify({ pid: orphan.pid }), { mode: 0o600 });
    const before = lstatSync(socket);
    const cli = resolve('dist/cli.js');
    const results = await Promise.all([ensureHub({ dir, socket }, cli), ensureHub({ dir, socket }, cli)]);
    pid = results[0]!.pid;
    assert.equal(results[1]!.pid, pid); assert.notEqual(pid, orphan.pid);
    assert.equal((await hubHealth(socket)).pid, pid);
    assert(!existsSync(join(dir, 'hub-start.lock')), 'Startup lock is released');
    assert.notEqual(lstatSync(socket).ino, before.ino, 'Recovered socket belongs to the new listener');
  } finally {
    if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill('SIGKILL');
    if (!pid) try { pid = (await hubHealth(socket)).pid; } catch {}
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      const end = Date.now() + 5000;
      while (existsSync(socket) && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup preserves non-socket paths and a live incompatible service', { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(realpathSync('/tmp'), 'ad-safe-'));
  const socket = join(dir, 'hub.sock');
  const cli = resolve('dist/cli.js');
  const paths = { dir, socket };
  const live = http.createServer((_req, res) => res.end(JSON.stringify({ service: 'agentdock', protocol: 2, pid: process.pid, managed: false })));
  try {
    writeFileSync(socket, 'not-a-socket', { mode: 0o600 });
    await assert.rejects(ensureHub(paths, cli), /not a private owned socket/);
    assert.equal(readFileSync(socket, 'utf8'), 'not-a-socket');
    rmSync(socket);
    await new Promise<void>((resolve, reject) => { live.once('error', reject); live.listen(socket, resolve); });
    chmodSync(socket, 0o600);
    const inode = lstatSync(socket).ino;
    await assert.rejects(ensureHub(paths, cli), /left untouched/);
    assert(live.listening); assert.equal(lstatSync(socket).ino, inode);
  } finally {
    if (live.listening) await new Promise<void>(resolve => live.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
