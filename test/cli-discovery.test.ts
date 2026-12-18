import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { discover, searchDirs } from '../src/cli-discovery.js';
import { VERSION } from '../src/protocol.js';
import { rpc, startHub } from '../src/transport.js';

function setup(t: TestContext) {
  const home = mkdtempSync('/tmp/ad-path-');
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const bin = join(home, '.local/bin');
  const dir = join(home, 'async-v7');
  for (const d of [bin,dir]) mkdirSync(d, {recursive:true, mode:0o700});
  return { home, bin, dir };
}

test('absolute PATH precedence, executable checks, symlinks and fresh lookup', t => {
  const { home, bin } = setup(t);
  const dirs = searchDirs(`:.:relative:${home}/node_modules/.bin:${home}:${home}`, home);
  assert.deepEqual(dirs.slice(0,2), [home, bin]);
  assert.equal(discover('claude-code', [bin]).status, 'CLI_NOT_FOUND');
  const file = join(home, 'tool');
  writeFileSync(file, '', {mode:0o600});
  symlinkSync(file, join(bin,'claude'));
  assert.equal(discover('claude-code', [bin]).status, 'CLI_NOT_EXECUTABLE');
  writeFileSync(join(home,'claude'), '', {mode:0o700});
  assert.equal(discover('claude-code', dirs).executable, join(home,'claude'));
});

// Real stdio children speak the three wire formats; no real CLI, login or model request.
const fixture = `#!${process.execPath}
const fs = require('node:fs');
const cmd = require('node:path').basename(process.argv[1]);
const sid = require('node:crypto').randomUUID();
const cwd = process.cwd();
const send = m => console.log(JSON.stringify(m));
fs.appendFileSync(process.env.HOME + '/started', cmd + '\\n');
if (cmd === 'agy') send({event:'init', init:{cwd}, conversation_id:sid});
require('node:readline').createInterface({input:process.stdin}).on('line', async line => {
  const m = JSON.parse(line);
  if (cmd === 'codex' && m.method !== 'turn/start') {
    if (m.id) send({id:m.id, result:{thread:{cwd, id:sid, turns:[]}}});
    return;
  }
  const text = m.message?.content ?? m.params.input[0].text;
  const { rpc } = await import(${JSON.stringify(new URL('../dist/transport.js',import.meta.url).href)});
  await rpc(process.env.AGENTDOCK_HOME + '/async-v7/hub.sock', 'claim', {pairingCode:text.match(/pairingCode="([a-f0-9]+)"/)[1]});
  if (cmd === 'agy') send({event:'result',result:{conversation_id:sid,status:'SUCCESS'}});
  if (cmd === 'claude') send({type:'result',session_id:m.session_id,subtype:'success'});
  if (cmd === 'codex') {
    send({id:m.id,result:{turn:{id:'init'}}});
    send({method:'turn/completed',params:{threadId:sid,turn:{id:'init',status:'completed'}}});
  }
});`;

test('restricted desktop PATH: two Claude, Codex and agy; only retry failed launches once', {timeout: 20000}, async t => {
  const { home, bin, dir } = setup(t);
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home; process.env.PATH = home;
  let challenge = '';
  const hub = await startHub({home:dir, sender: async (_,body) => { challenge = body; return {status:'queued'}; }});
  const call = (method:string, input:object) => rpc(hub.socket, method, input);
  try {
    writeFileSync(join(home,'codex'), fixture, {mode:0o700});
    for (const command of ['claude','agy']) writeFileSync(join(bin,command), '#!/no/such/interpreter\n', {mode:0o700});
    await call('register',{host:'codex',sessionId:randomUUID(),name:'owner'});
    const {connectionToken} = await call('claim',{pairingCode:challenge.match(/pairingCode="([a-f0-9]+)"/)![1]});
    const p = { connectionToken, requestId:randomUUID(), cwd:dir, targets:['claude-code','claude-code','codex','antigravity'].map(host=>({host})) };
    const result = await call('create_and_connect', p);
    assert.deepEqual(result.connections.map((c:any) => c.code ?? c.status), ['CLI_SPAWN_FAILED','CLI_SPAWN_FAILED','connected','CLI_SPAWN_FAILED']);
    assert.equal(result.nextRetryAttempt,1);
    const retry = {...p,retryAttempt:1};
    await assert.rejects(call('create_and_connect',{...retry,requestId:randomUUID()}));
    await assert.rejects(call('create_and_connect',{...retry,cwd:home}));
    await assert.rejects(call('create_and_connect',{...retry,retryAttempt:2}));
    for (const command of ['claude','agy']) writeFileSync(join(bin,command), fixture);
    const doctor = await promisify(execFile)(process.execPath,[resolve('dist/cli.js'),'doctor'],{env:{AGENTDOCK_HOME:home,PATH:'/usr/bin'}});
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.hubVersion, VERSION); assert.equal(report.versionMatch,true); assert.equal(report.busy,true);
    assert.equal(report.cli.find((c:any) => c.command==='agy').executable, join(bin,'agy'));
    assert.deepEqual(await call('create_and_connect', p), result);
    await Promise.all([call('create_and_connect', retry),call('create_and_connect', retry)]);
    const final = await call('create_and_connect', retry);
    assert.deepEqual(final.connections.map((c:any)=>c.status),Array(4).fill('connected'));
    assert.deepEqual(final.connections[2],result.connections[2]);
    assert.deepEqual(readFileSync(join(home,'started'),'utf8').trim().split('\n').sort(),['agy','claude','claude','codex']);
  } finally { await hub.close(); Object.assign(process.env,saved); }
});

test('unversioned manual Hub: diagnostic is honest and no create or restart is attempted', async t => {
  const {home,dir}=setup(t);
  let writes=0;
  const old=createServer((req,res)=>{
    if (req.method!=='GET' || req.url!=='/health') writes++;
    res.end(JSON.stringify({service:'agentdock',protocol:7,asyncTasks:1,managedCli:true,managed:false,pid:process.pid}));
  });
  await new Promise<void>(done=>old.listen(join(dir,'hub.sock'),done));
  chmodSync(join(dir,'hub.sock'),0o600);
  const run=(...args:string[])=>promisify(execFile)(process.execPath,[resolve('dist/cli.js'),...args],{env:{AGENTDOCK_HOME:home}});
  try {
    const report=JSON.parse((await run('doctor')).stdout);
    assert.equal(report.versionMatch,false); assert.equal(report.cli,null); assert.match(report.nextAction,/Manual Hub/);
    const child=run('call','create_and_connect'); child.child.stdin!.end('{}');
    await assert.rejects(child,/HUB_VERSION_MISMATCH/);
    assert.equal(writes,0); assert(old.listening);
  } finally { old.close(); }
});
