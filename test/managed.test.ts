import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AsyncHub } from '../src/async-hub.js';
import type { Launcher } from '../src/cli-session.js';

function setup(t: TestContext) {
  const dir = mkdtempSync('/tmp/ad-managed-');
  let hub: AsyncHub, last = '', started = 0, fallback = 0;
  const creds = new Map<string,string>();
  const messages = new Map<string,string[]>();
  const deaths = new Map<string, (reason: string) => void>();
  const delayed = new Map<string, () => void>();
  const call = (method: string, input: object) => hub.call(method, input) as Promise<any>;
  const code = (s: string) => s.match(/pairingCode="([0-9a-f]+)"/)![1];
  async function actor(name: string) {
    await call('register', { host: 'codex', sessionId: randomUUID(), name });
    return { connectionToken: (await call('claim', { pairingCode: code(last) })).connectionToken };
  }
  const launch: Launcher = ({name}, cwd, home, end, turn) => {
    started++; deaths.set(name, end); messages.set(name, []);
    const sid = randomUUID();
    if (name === 'missing') throw new Error('mock missing command');
    if (name === 'legacy') end('Cannot start claude; check installation and PATH');
    return { busy: false, ready: Promise.resolve(sid), stop() { end('exit'); }, async submit(body) {
      if (body.startsWith('[AgentDock pairing]')) {
        assert(body.includes(sid));
        if (name !== 'unclaimed') creds.set(name,(await call('claim', { pairingCode: code(body) })).connectionToken);
        if (name === 'delayed') delayed.set(name, () => turn(true)); else turn(true);
      } else messages.get(name)!.push(body);
      return { status: 'cli_submitted' };
    } };
  };
  function open() { hub = new AsyncHub(dir, async (_, body) => { last = body; fallback++; return { status: 'queued' }; }, launch); }
  open();
  t.after(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
  return { call, actor, dir, creds, messages, delayed, deaths, get started() { return started; }, get fallback() { return fallback; },
    get busy() { return hub.busy; }, async restart() { await hub.close(); open(); } };
}

test('CLI claim and native completion both required; concurrent retry is a snapshot, not a second launch', async t => {
  const h = setup(t); const a = await h.actor('owner'); const b = await h.actor('other');
  const p = { ...a, requestId: randomUUID(), cwd: h.dir, targets: [{ host:'codex', name:'delayed' }] };
  const create = h.call('create_and_connect', p);
  await new Promise(r => setImmediate(r));
  assert.equal((await h.call('create_and_connect', p)).connections[0].status, 'pairing');
  assert.equal((await h.call('status', a)).connection, null);
  await assert.rejects(h.call('status', { ...b, requestId:p.requestId }));
  await assert.rejects(h.call('create_and_connect', { ...p, ...b }));
  await assert.rejects(h.call('create_and_connect', { ...p, cwd:'/' }));
  h.delayed.get('delayed')!(); const result = await create;
  assert.equal(result.connections[0].status, 'connected'); assert.equal(h.started,1);
  assert.equal((await h.call('status',a)).connection.connectionId,result.connections[0].connectionId);
  assert.deepEqual(await h.call('create_and_connect',p),result); assert(h.busy);
  const token = h.creds.get('delayed')!;
  assert(!JSON.stringify(result).includes(token)); assert(!readFileSync(join(h.dir,'registry.db')).includes(token));
  await h.call('send',{ ...a, message:'Hello' }); assert(h.messages.get('delayed')![0]!.endsWith('\nHello'));
});

test('batch preserves default, isolates partial failures and handles additional connection notices independently', async t => {
  const h = setup(t); const a = await h.actor('creator'); await h.actor('old');
  const old = await h.call('connect',{...a,target:'old'});
  const p = { ...a, requestId:randomUUID(), cwd:h.dir, targets:[{host:'codex',name:'new'}, {host:'antigravity',name:'ag'},
    {host:'claude-code',name:'unclaimed'}, {host:'codex',name:'missing'}, {host:'codex',name:'new'}] };
  const batch = await h.call('create_and_connect',p);
  assert.deepEqual(batch.connections.map((r:any)=>r.status),['connected','connected','failed','failed','failed']);
  assert.equal(h.started,4); assert.deepEqual(await h.call('create_and_connect',p),batch);
  const status = await h.call('status',a); assert.equal(status.connection.connectionId,old.connectionId);assert.equal(status.additionalConnections.length,2);
  const { connectionId } = batch.connections[1];
  await assert.rejects(h.call('disconnect',{...a,connectionId}));
  const { noticeId } = await h.call('disconnect',{...a,connectionId,userConfirmed:true});
  await assert.rejects(h.call('acknowledge_disconnect',{ connectionToken:h.creds.get('new'),connectionId,noticeId }));
  await h.call('acknowledge_disconnect',{ connectionToken:h.creds.get('ag'),connectionId,noticeId });
  assert.equal((await h.call('status',a)).additionalConnections.length,1);
  assert.equal((await h.call('status',a)).connection.connectionId,old.connectionId);
  assert.equal((await h.call('status',{target:'ag'})).status,'online');
});

test('closed, crashed and restarted CLI routes never fall back to apps or respawn', async t => {
  const h = setup(t); const a = await h.actor('caller'); const b = await h.actor('other');
  const p = {...a,requestId:randomUUID(),cwd:h.dir,targets:['A','B','C'].map(name=>({host:'antigravity',name}))};
  await h.call('create_and_connect',p);
  await assert.rejects(h.call('close_session',{...b,target:'A',userConfirmed:true}));
  await assert.rejects(h.call('close_session',{...a,target:'A'}));
  await h.call('close_session',{...a,target:'A',userConfirmed:true});
  h.deaths.get('B')!('exit');assert.equal((await h.call('status',{target:'B'})).status,'offline');
  await h.restart(); assert(!h.busy);
  const snap=await h.call('create_and_connect',p);assert.equal(h.started,3);
  assert.deepEqual(snap.connections.map((r:any)=>r.status),['closed','offline','offline']);
  for (const target of ['A','B','C']) assert.equal((await h.call('send',{...a,target,message:'test'})).receipt.status,'not_sent');
  assert.equal(h.fallback,2);
});

test('beta.4 launch failure retries survive restarts, never replay pairing failures or stale attempts', async t => {
  const h = setup(t); const a = await h.actor('owner');
  const p = {...a, requestId:randomUUID(), cwd:h.dir, targets:[{host:'claude-code',name:'legacy'}, {host:'codex',name:'unclaimed'}]};
  const first = await h.call('create_and_connect',p);
  assert.equal(first.nextRetryAttempt,1); assert.equal(h.started,2);
  const retry = {...p,retryAttempt:1};
  const result = await h.call('create_and_connect',retry);
  assert.equal(result.nextRetryAttempt,2); assert.equal(h.started,3);
  await h.restart();
  assert.deepEqual(await h.call('create_and_connect',retry),result);
  assert.equal(h.started,3);
});

test('only authenticated callers, absolute existing cwd and strict CLI targets can start a process',async t=>{
  const h=setup(t);const a=await h.actor('caller');
  const p={...a,requestId:randomUUID(),cwd:h.dir,targets:[{host:'codex'}]};
  for(const override of [{connectionToken:'0'.repeat(64)},{cwd:'.'},{cwd:join(h.dir,'missing')},{targets:[]},
    {targets:[{host:'t3'}]},{targets:[{host:'codex',model:'--help'}]},{targets:[{host:'codex',command:'custom'}]}]) {
    await assert.rejects(h.call('create_and_connect',{...p,...override}));
  }
  assert.equal(h.started,0);
});
