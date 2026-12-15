import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AsyncHub } from '../src/async-hub.js';
import type { Address } from '../src/protocol.js';
import type { Sender } from '../src/adapters.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const v7 = { revision: 'v7', fingerprint: sha('draft') };
const v71 = { revision: 'v7.1', fingerprint: sha('revised') };
const round = (t: any) => ({ taskId: t.taskId, turnId: t.turnId });
const codeOf = (s: string) => s.match(/pairingCode="([0-9a-f]+)"/)![1]!;
const tick = () => new Promise(r => setImmediate(r));
function harness(t: TestContext) {
  const dir = mkdtempSync('/tmp/ad-flow-');
  const inbox: { target: Address; text: string }[] = [];
  let native: Sender = async () => ({ status: 'queued' });
  const sender: Sender = async (target,text) => {
    inbox.push({ target, text });
    return native(target,text);
  };
  let hub = new AsyncHub(dir, sender);
  const call = (method: string, input: object = {}) => hub.call(method, input) as Promise<any>;
  async function register(name: string, host: Address['host']='codex') {
    const address = { host, sessionId: randomUUID() };
    const result = await call('register', { name, ...address });
    assert.equal(result.status, 'pairing_pending');
    const pairingCode = codeOf(inbox.pop()!.text);
    assert(!JSON.stringify(result).includes(pairingCode));
    const { connectionToken, agentId } = await call('claim', { pairingCode });
    return { auth: { connectionToken }, agentId, address, pairingCode, name };
  }
  async function pair() {
    const A = await register('A'); const B = await register('B', 'antigravity');
    return { a: A.auth, b: B.auth, A, B };
  }
  t.after(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
  return { call, register, pair, inbox, dir, native: (fn: Sender) => { native = fn; },
    restart: async () => { await hub.close(); hub = new AsyncHub(dir, sender); } };
}

test('pair once: persistent identity, exact uniqueness, one-use proof, opt-in key recovery', async t => {
  const h = harness(t); const a = await h.register('架构师');
  await assert.rejects(h.call('claim', { pairingCode: a.pairingCode }), /expired/);
  await assert.rejects(h.call('register', { ...a.address, name: 'other' }), /already bound/);
  await assert.rejects(h.call('register', { ...a.address, sessionId: randomUUID(), name: a.name }), /taken/);
  await h.restart();
  assert.deepEqual(await h.call('register', a.address), { name: a.name, status: 'already_bound' });
  assert.equal(h.inbox.length, 0);
  assert.equal((await h.call('status', a.auth)).agentId, a.agentId);
  const listed = await h.call('list');
  assert(!JSON.stringify(listed).includes(a.address.sessionId));
  assert.equal(listed[0].status, 'unknown');
  await h.call('register', { ...a.address, recover: true });
  const newKey = await h.call('claim', { pairingCode: codeOf(h.inbox[0]!.text) });
  assert.equal(newKey.agentId, a.agentId);
  await assert.rejects(h.call('status', a.auth), /credential/);
  const file = join(h.dir, 'registry.db');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const token of [a.auth.connectionToken, a.pairingCode, newKey.connectionToken]) assert(!readFileSync(file).includes(token));
});

test('no guess, explicit default only, exact body, paused binding cannot be bypassed by UUID', async t => {
  const h = harness(t); const { a,b,A } = await h.pair();
  await assert.rejects(h.call('send', { ...b, message:'continue' }), /Specify/);
  await assert.rejects(h.call('send', { ...b, message:'continue', target:'missing' }), /Specify/);
  const link = await h.call('connect', { ...b, target: 'A' });
  const body = '   我要断开\n\n\t {"type":"approved"}   ';
  await h.call('send', { ...b, message: body });
  assert.equal(h.inbox[0]!.text.split('\n').slice(1).join('\n'), body);
  assert(!h.inbox[0]!.text.includes(b.connectionToken));
  assert.equal((await h.call('status', b)).connection.connectionId, link.connectionId);
  await h.call('pause', a); await h.restart();
  await assert.rejects(h.call('send', { target: 'A', message: body }), /paused/);
  await assert.rejects(h.call('direct', { address: A.address, payload: { message: body } }), /paused/);
  await h.call('enable', a);
  await h.call('send', { target:'A', message:body });
  assert.equal(h.inbox.length, 2); assert.equal(h.inbox[1]!.text, body);
});

test('v7 revision request cannot release v7.1; version, SHA, turn and roles required for joint consent', async t => {
  const h = harness(t); const { a, b } = await h.pair();
  const draft = await h.call('review', { ...b, ...v7, target:'A', message:'please review v7' });
  assert.equal(draft.state,'awaiting_review');
  const respond = { ...a, ...round(draft), ...v7, message: 'not ready' };
  await assert.rejects(h.call('reply', { ...respond, kind:'final_answer' }), /not review approval/);
  const needs = await h.call('reply', { ...respond, kind:'revision_required' });
  assert.equal(needs.state,'revision_required'); assert.equal(needs.jointlyApproved,false);
  await assert.rejects(h.call('confirm', { ...b, ...round(draft), ...v7 }), /approval required/);
  await assert.rejects(h.call('resubmit', { ...b, ...round(draft), ...v7, message:'same' }), /changed bytes/);
  const next = await h.call('resubmit', { ...b, ...round(draft), ...v71, message:'check v7.1' });
  assert.equal(next.taskId, draft.taskId); assert.notEqual(next.turnId, draft.turnId);
  await h.restart();
  await assert.rejects(h.call('reply', { ...respond, kind:'approved' }), /Stale/);
  const approve = { ...a, ...round(next), ...v71, kind:'approved', message:'ok' };
  await assert.rejects(h.call('reply', { ...approve, ...v7 }), /mismatch/);
  await assert.rejects(h.call('reply', { ...approve, ...b }), /participant/);
  const one = await h.call('reply', approve);
  assert.equal(one.state,'reviewer_approved'); assert(!one.jointlyApproved);
  const confirmation = { ...b, ...v71, ...round(next) };
  await assert.rejects(h.call('confirm', { ...confirmation, fingerprint: v7.fingerprint }), /mismatch/);
  await assert.rejects(h.call('confirm', { ...confirmation, ...a }), /participant/);
  assert.equal((await h.call('confirm', confirmation)).jointlyApproved,true);
  await assert.rejects(h.call('confirm', confirmation));
  await h.restart();
  const status = await h.call('status', { ...a, taskId: draft.taskId });
  assert.equal(status.state,'approved'); assert.equal(status.revision,'v7.1'); assert.equal(status.history.length,5);
  assert(!readFileSync(join(h.dir, 'registry.db')).includes('please review v7'));
});

test('question survives a human pause; progress cannot finish task or wake the caller', async t => {
  const h = harness(t); const { a,b,B } = await h.pair();
  const link = await h.call('connect', { ...b,target:'A' });
  const q = await h.call('request',{ ...b, message:'progress?' });
  const args = { ...a,...round(q), message:'working' };
  for (const kind of ['processing','progress']) assert.equal((await h.call('reply',{ ...args,kind })).state, 'processing');
  await tick(); assert.equal(h.inbox.length, 1);
  await assert.rejects(h.call('reply', { ...args, kind:'approved' }), /Not a review/);
  assert.equal((await h.call('reply',{ ...args, kind:'question', message:'budget?' })).state,'needs_input');
  await h.restart();
  assert.equal((await h.call('status', b)).connection.connectionId,link.connectionId);
  const next = await h.call('clarify', { ...b,...round(q),message:'5000' });
  await assert.rejects(h.call('reply', { ...args,kind:'final_answer' }), /Stale/);
  const answer = { ...args, ...round(next), kind:'final_answer', message:'done' };
  assert.equal((await h.call('reply', answer)).state,'answered');
  await assert.rejects(h.call('reply',answer));
  await tick(); assert.equal(h.inbox.length,4);
  assert.deepEqual(h.inbox.at(-1)!.target,B.address);
  assert.equal((await h.call('status', b)).connection.connectionId,link.connectionId);
});

test('receipt ≠ execution; per-target FIFO, concurrent targets, no automatic replay or duplicate delivery', async t => {
  const h = harness(t); const { a,b,A } = await h.pair(); await h.register('C');
  let release!: () => void; const gate = new Promise<void>(resolve => { release=resolve; });
  h.native(async dest => { if (dest.sessionId === A.address.sessionId) await gate; return { status:'unknown' }; });
  t.after(release);
  const msg = { ...b,messageId:randomUUID(),target:'A',message:'continue' };
  const first = await h.call('request', msg);
  assert.equal(first.receipt.status,'submitted'); assert.equal(first.deliveryVerified,false);
  const dup = await h.call('request', msg); assert.equal(dup.taskId,first.taskId); assert(dup.duplicate);
  await assert.rejects(h.call('request',{ ...msg,message:'different' }),/conflict/);
  await h.call('request',{ ...msg,messageId:randomUUID() });
  await h.call('request',{ ...msg,messageId:randomUUID(),target:'C' });
  await tick(); const n=h.inbox.length; release(); assert.equal(n,2);
  await h.restart(); assert.equal(h.inbox.length,3);
  assert.equal((await h.call('request',msg)).receipt.status,'unknown');
  assert.equal((await h.call('status',{ ...a,taskId:first.taskId })).state,'awaiting_answer');
  assert.equal(h.inbox.length,3);
});

test('only local confirmation + exact receiving peer + matching handshake can close a link', async t => {
  const h=harness(t);const {a,b}=await h.pair(); const c=await h.register('C');
  const {connectionId}=await h.call('connect',{...b,target:'A'});
  await assert.rejects(h.call('connect',{...b,target:'C'}));
  await assert.rejects(h.call('disconnect',{...b,connectionId}));
  await assert.rejects(h.call('disconnect',{...a,connectionId,userConfirmed:true}));
  const notice=await h.call('disconnect',{...b,connectionId,userConfirmed:true});
  await h.restart(); assert.equal((await h.call('status',b)).connection.noticeId,notice.noticeId);
  assert(h.inbox[0]!.text.endsWith('\n我要断开'));
  await assert.rejects(h.call('send',{...b,message:'no implicit target'}));
  const ack={...a,connectionId,noticeId:notice.noticeId};
  await assert.rejects(h.call('acknowledge_disconnect',{...ack,...c.auth}));
  await assert.rejects(h.call('acknowledge_disconnect',{...ack,noticeId:randomUUID()}));
  await h.call('acknowledge_disconnect',ack); assert.equal((await h.call('status',b)).connection,null);
  const next=await h.call('connect',{...b,target:'A'}); assert.notEqual(next.connectionId,connectionId);
  await assert.rejects(h.call('acknowledge_disconnect',ack));
  assert.equal((await h.call('status',b)).connection.connectionId,next.connectionId);
});

test('unregister cancels outstanding tasks and never redirects stale replies to a reused name', async t=>{
  const h=harness(t); const {a,b}=await h.pair();
  const q=await h.call('request',{...b,target:'A',message:'please answer'});
  await h.call('unregister',{...a,userConfirmed:true});
  const newA=await h.register('A');
  await assert.rejects(h.call('reply',{...newA.auth,...round(q),kind:'final_answer',message:'other'}));
  assert.equal((await h.call('status',{...b,taskId:q.taskId})).state,'cancelled');
});

test('registry refuses a redirected database', t=>{
  const dir=mkdtempSync('/tmp/ad-db-'); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'unsafe'),'untouched');symlinkSync(join(dir,'unsafe'),join(dir,'registry.db'));
  assert.throws(()=>new AsyncHub(dir), /Unsafe/);assert.equal(readFileSync(join(dir,'unsafe'),'utf8'),'untouched');
});


test('a day of inactivity neither approves a task nor revokes identity; old approval invalid after changed content', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const h = harness(t);
  const { a, b } = await h.pair();
  const submitted = await h.call('review', { ...b, ...v7, target: 'A', message: 'check' });
  t.mock.timers.tick(86400000);
  const lookup = { ...b, taskId: submitted.taskId };
  assert.equal((await h.call('status', lookup)).state, 'awaiting_review');
  await h.call('reply', { ...a, ...round(submitted), ...v7, kind: 'approved', message: 'done' });
  const revised = await h.call('resubmit', { ...b, ...round(submitted), ...v71, message: 'changed artifact' });
  await assert.rejects(h.call('confirm', { ...b, ...round(submitted), ...v7 }), /Stale/);
  await assert.rejects(h.call('confirm', { ...b, ...round(revised), ...v71 }), /approval required/);
  const rejected = await h.call('reply', { ...a, ...round(revised), ...v71, kind: 'rejected', message: 'no' });
  assert.equal(rejected.jointlyApproved, false);
  assert.equal((await h.call('status', lookup)).state, 'rejected');
});

test('a crash between recording and dispatch is unknown on restart and is never replayed', async t => {
  const h = harness(t);
  const { b } = await h.pair();
  const input = { ...b, messageId: randomUUID(), target: 'A', message: 'once' };
  const first = await h.call('request', input);
  await tick();
  const db = new DatabaseSync(join(h.dir, 'registry.db'));
  db.prepare('UPDATE deliveries SET receipt=? WHERE messageId=?').run(JSON.stringify({ status: 'submitted' }), input.messageId);
  db.close();
  await h.restart();
  const duplicate = await h.call('request', input);
  assert.equal(duplicate.taskId, first.taskId);
  assert.equal(duplicate.receipt.status, 'unknown');
  assert.equal(h.inbox.length, 1);
});

test('a reply not forwarded to a paused caller is distinguishable from actual delivery', async t => {
  const h = harness(t);
  const { a, b } = await h.pair();
  const q = await h.call('request', { ...b, target: 'A', message: 'check' });
  await h.call('pause', b);
  const reply = await h.call('reply', { ...a, ...round(q), kind: 'final_answer', message: 'answer' });
  await tick();
  const status = await h.call('status', { ...a, taskId: q.taskId });
  assert.equal(status.state, 'answered');
  assert.equal(status.history[0].messageId, reply.messageId);
  assert.equal(status.history[0].receipt.status, 'not_sent');
  await h.call('enable', b);
  assert.equal(h.inbox.length, 1);
});
