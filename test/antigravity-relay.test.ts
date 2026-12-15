import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const cli = resolve('dist/cli.js');
test('Shell sender relays only to the requested ID through a mock App Sidecar, without retry or shell expansion', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(realpathSync('/tmp'), 'ad-send-'));
  const socket = join(dir, 'ag-send', 'hub.sock');
  const log = join(dir, 'mock-calls');
  const env = { AGENTDOCK_HOME: dir, PATH: dir };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 5000 });
  const id = randomUUID();
  const text = `  继续\n$(touch ${dir}/unexpected) ' " ;\t`;
  writeFileSync(join(dir, 'agentapi'), `#!${process.execPath}\n` + `
    const args = process.argv.slice(2);
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');
    if (args[2] === 'mock failure') { console.error('private stderr'); process.exit(1); }
    console.log('private stdout');
  `, { mode: 0o700 });
  const manifest = JSON.parse(invoke('antigravity-sidecar-config').stdout);
  assert.equal(manifest.command, process.execPath);
  assert.deepEqual(manifest.args, [cli, 'antigravity-sidecar']);
  assert.match(invoke('send', id, text).stderr, /Sidecar 未连接/);
  assert.match(invoke('antigravity-sidecar').stderr, /ANTIGRAVITY_LS_ADDRESS/);
  const child = spawn(manifest.command, manifest.args, { env: { ...env, ANTIGRAVITY_LS_ADDRESS: 'mock-only' }, stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    const deadline = Date.now() + 4000;
    while (!existsSync(socket) && child.exitCode === null && Date.now() < deadline) await delay(20);
    assert.equal(statSync(socket).mode & 0o777, 0o600);
    assert.notEqual(invoke('send', '--as-user', text).status, 0);
    const ok = invoke('send', id, text);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { status: 'agentapi_exited_ok', conversationId: id, deliveryVerified: false });
    assert(!existsSync(join(dir, 'unexpected')));
    const fail = invoke('send', id, 'mock failure');
    assert.equal(fail.status, 1);
    assert.doesNotMatch(fail.stderr + fail.stdout, /mock failure|private stderr/);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row)), [
      ['send-message', id, text], ['send-message', id, 'mock failure'],
    ]);
  } finally {
    child.kill('SIGTERM'); await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
