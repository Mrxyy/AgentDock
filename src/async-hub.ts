import { randomUUID, timingSafeEqual } from 'node:crypto';
import { deliver, probe, type Presence, type Receipt, type Sender } from './adapters.js';
import { localKey, localProof } from './t3.js';
import { address, descriptions, instructions, schemas, localBinding, type Address, type Command, type Input, type Method } from './protocol.js';
import { digest, Registry, type Agent, type Link } from './registry.js';
import { advance, newTask, taskView, type Task } from './tasks.js';

const SHELL = 'shell';
type EventCommand = Extract<Command, { method: 'send' | 'request' | 'review' | 'reply' | 'clarify' | 'resubmit' | 'confirm' | 'disconnect' | 'acknowledge_disconnect' }>;
type Destination = Address & { agentId?: string };
type Plan = { messageId: string; target: Destination; body: string };
const badTarget = 'Specify an exact registered name or connect to a user-selected peer first';
const outcome = (status: string) => ({ status });

export class AsyncHub {
  private store: Registry;
  private queues = new Map<string, Promise<Receipt>>();
  private presence = new Map<string, Presence>();
  private checking?: Promise<void>;
  private observedAt = 0;
  constructor(private dir: string, private send: Sender = deliver) { this.store = new Registry(dir); }
  get busy() { return this.queues.size > 0; }
  async close() {
    await Promise.allSettled([...this.queues.values()]);
    this.store.close();
  }
  heartbeat() {
    if (!this.checking) this.checking = probe(this.store.agents().filter(a => !a.paused)).then(map => {
      this.presence = map; this.observedAt = Date.now();
    }).finally(() => { this.checking = undefined; });
    return this.checking;
  }
  private view(a: Agent) {
    const fresh = Date.now() - this.observedAt < 60000;
    const presence = fresh ? this.presence.get(`${a.host}:${a.sessionId}`) : undefined;
    return { name: a.name, host: a.host, status: a.paused ? 'paused' : presence ?? 'unknown', checkedAt: presence ? this.observedAt : null };
  }
  private status(p: Input<'status'>) {
    const a = p.connectionToken ? this.store.authenticate(p.connectionToken) : undefined;
    if ([p.target, p.taskId, p.messageId].filter(Boolean).length > 1) throw new Error('Select only one status query');
    if (p.messageId) {
      const d = this.store.delivery(p.messageId);
      const actor = a?.agentId ?? SHELL;
      if (!d || (actor !== d.author && actor !== d.recipient)) throw new Error('Unknown message for this participant');
      return { messageId: p.messageId, taskId: d.taskId, event: JSON.parse(d.event), receipt: JSON.parse(d.receipt), deliveryVerified: false };
    }
    if (p.target) return this.view(this.peer(p.target));
    if (!a) throw new Error('Specify a target, a Shell messageId or your own connectionToken');
    if (p.taskId) {
      const t = this.store.task(p.taskId, a.agentId);
      return { ...taskView(t), role: a.agentId === t.caller ? 'caller' : 'receiver', history: this.store.history(t.taskId) };
    }
    const link = this.store.link(a.agentId);
    const notices = this.store.all<Link>('SELECT * FROM links WHERE receiver=? AND noticeId IS NOT NULL', a.agentId);
    return { ...this.view(a), agentId: a.agentId, connection: link ? { connectionId: link.connectionId, target: this.store.agent(link.receiver).name, noticeId: link.noticeId } : null,
      notices: notices.map(l => ({ connectionId: l.connectionId, noticeId: l.noticeId, from: this.store.agent(l.caller).name })), tasks: this.store.recent(a.agentId) };
  }
  private peer(name?: string, a?: Agent) {
    const link = !name && a ? this.store.link(a.agentId) : undefined;
    const peer = name ? this.store.named(name) : link && !link.noticeId ? this.store.agent(link.receiver) : undefined;
    if (!peer) throw new Error(badTarget);
    if (peer.agentId === a?.agentId) throw new Error('Choose another original conversation');
    return peer;
  }
  // Queue only in memory, ordered per native address. Re-check binding at dispatch, not just at enqueue.
  private enqueue(target: Destination, body: string, messageId?: string, pairing = false) {
    const key = `${target.host}:${target.sessionId}`;
    const job = Promise.resolve(this.queues.get(key)).then(async (): Promise<Receipt> => {
      const current = this.store.bound(target);
      if (!pairing && (current?.paused || current?.agentId !== target.agentId)) return { status: 'not_sent', detail: 'Binding paused or changed' };
      try { return await this.send({ host: target.host, sessionId: target.sessionId }, body); }
      catch { return { status: 'unknown' }; }
    }).then(receipt => {
      if (messageId) this.store.finish(messageId, receipt);
      return receipt;
    }).finally(() => { if (this.queues.get(key) === job) this.queues.delete(key); });
    this.queues.set(key, job);
    return job;
  }
  private async register(input: Input<'register'>) {
    const { name, code } = this.store.transaction(() => this.store.challenge(input));
    if (!code) return { name, status: 'already_bound' };
    const body = `[AgentDock pairing] ${name} · ${input.host}:${input.sessionId}\n仅在此原会话内调用 agentdock_claim(pairingCode="${code}") 完成绑定。五分钟有效，不转发或展示凭据。`;
    const receipt = await this.enqueue(input, body, undefined, true);
    if (receipt.status === 'not_sent') this.store.run('DELETE FROM challenges WHERE code=?', digest(code));
    return { name, status: receipt.status === 'not_sent' ? 'not_sent' : 'pairing_pending', receipt, deliveryVerified: false };
  }
  private plan(cmd: EventCommand, messageId: string, a: Agent | undefined, direct?: Address) {
    let target: Destination;
    let body = 'message' in cmd.input ? cmd.input.message : '';
    let task: Task | undefined;
    let localOnly = false;
    let event: Record<string, unknown> = { type: cmd.method };
    const actor = a?.agentId ?? SHELL;
    if (cmd.method === 'send' || cmd.method === 'request' || cmd.method === 'review') {
      target = direct ? this.store.bound(direct) ?? direct : this.peer(cmd.input.target, a);
      if (cmd.method !== 'send') {
        task = newTask(cmd, actor, target.agentId!);
        event.action = 'Check agentdock_status for this task. Reply with agentdock_reply and this turnId. Progress is not final.';
      }
    } else if (cmd.method === 'disconnect') {
      const link = this.store.link(actor);
      if (!link || link.connectionId !== cmd.input.connectionId || link.noticeId) throw new Error('No matching active connection');
      const noticeId = randomUUID();
      target = this.store.agent(link.receiver);
      this.store.run('UPDATE links SET noticeId=? WHERE caller=?', noticeId, actor);
      event = { type: 'disconnect_requested', connectionId: link.connectionId, noticeId, action: 'agentdock_acknowledge_disconnect' };
      body = '我要断开';
    } else if (cmd.method === 'acknowledge_disconnect') {
      const { connectionId, noticeId } = cmd.input;
      const link = this.store.one<Link>('DELETE FROM links WHERE connectionId=? AND receiver=? AND noticeId=? RETURNING *', connectionId, actor, noticeId);
      if (!link) throw new Error('Unknown or stale disconnect notice');
      target = this.store.agent(link.caller);
      event = { type: 'disconnected', connectionId, noticeId };
      body = '已确认断开，保留身份。';
    } else {
      const previous = this.store.task(cmd.input.taskId, actor);
      task = advance(previous, cmd, actor);
      target = this.store.agent(actor === task.receiver ? task.caller : task.receiver);
      if (cmd.method === 'reply') {
        event.type = cmd.input.kind === 'approved' ? 'reviewer_approved' : cmd.input.kind;
        localOnly = ['progress', 'processing'].includes(cmd.input.kind);
        if (task.state === 'revision_required') event.action = 'Not accepted. Revise and call agentdock_resubmit with new revision and SHA-256 on this same task.';
        if (task.state === 'reviewer_approved') event.action = 'Check exact file hash and call agentdock_confirm. Not jointly accepted yet.';
        if (task.state === 'needs_input') event.action = 'Ask local user if needed; continue via agentdock_clarify.';
      } else if (cmd.method === 'confirm') {
        event.type = 'jointly_approved'; body = '双方已确认同一版本。';
      } else event.action = 'Review this new round and use agentdock_reply with the new turnId.';
    }
    if (task) {
      this.store.save(task);
      Object.assign(event, taskView(task));
    }
    const bound = target.agentId ? this.store.agent(target.agentId) : undefined;
    if (bound?.paused && !localOnly && ['request','review','send','resubmit','clarify','disconnect'].includes(cmd.method)) throw new Error('Target paused; not sent');
    if (target.host === 't3' && cmd.method !== 'send') {
      event.route = 'T3: use local AgentDock self call <method> in this thread with JSON on stdin, no connectionToken.';
    }
    const sender = a?.name ?? 'Shell';
    // Keep control metadata separate from the untouched body. Never include capabilities.
    if (!body.trim()) throw new Error('Empty message');
    if (cmd.method !== 'send' || a) body = `[AgentDock] ${JSON.stringify({ messageId, from: sender, ...event })}\n${body}`;
    if (!body.trim() || body.length > 24000) throw new Error('Native body including metadata must fit 1–24000 characters');
    return { target, body, task, event, localOnly };
  }
  private dispatch(cmd: EventCommand, direct?: Address) {
    const messageId = cmd.input.messageId ?? randomUUID();
    const token = 'connectionToken' in cmd.input ? cmd.input.connectionToken : undefined;
    const a = token ? this.store.authenticate(token) : undefined;
    const author = a?.agentId ?? SHELL;
    const hash = digest(JSON.stringify([cmd.method, { ...cmd.input, connectionToken: undefined }, direct]));
    let plan: Plan | undefined;
    const result = this.store.transaction(() => {
      const existing = this.store.delivery(messageId);
      if (existing) {
        if (existing.author !== author || existing.digest !== hash) throw new Error('Message ID conflict');
        const current = existing.taskId ? taskView(this.store.task(existing.taskId, author)) : {};
        return { ...JSON.parse(existing.event), ...current, messageId, receipt: JSON.parse(existing.receipt), duplicate: true, deliveryVerified: false };
      }
      const { target, body, task, event, localOnly } = this.plan(cmd, messageId, a, direct);
      const receipt = outcome(localOnly ? 'recorded' : 'submitted');
      this.store.record(messageId, author, target.agentId ?? 'direct', hash, task?.taskId, event, receipt);
      if (!localOnly) plan = { messageId, target, body };
      return { ...event, messageId, receipt, deliveryVerified: false };
    });
    if (!plan) return result;
    const delivery = this.enqueue(plan.target, plan.body, messageId);
    // A one-way send returns the native submission evidence, never a model answer.
    if (cmd.method === 'send') return delivery.then(receipt => ({ ...result, receipt }));
    void delivery.catch(() => { /* A crash before a durable receipt becomes unknown on restart. */ });
    return result;
  }
  async call(method: string, input: unknown) {
    if (method === 't3_local') {
      const { threadId, name, create, proof } = localBinding.parse(input);
      const key = localKey(this.dir);
      const expected = localProof(key, threadId, create ? `bind:${name ?? ''}` : 'lookup');
      if (!timingSafeEqual(Buffer.from(expected), Buffer.from(proof))) throw new Error('Invalid local thread proof');
      return this.store.transaction(() => this.store.bindT3(threadId, name, create, agentId => localProof(key, threadId, `credential:${agentId}`)));
    }
    if (method === 'direct') {
      const dest = address.parse((input as any)?.address);
      const parsed = schemas.send.omit({ target: true, connectionToken: true }).parse((input as any)?.payload);
      return this.dispatch({ method: 'send', input: parsed }, dest);
    }
    if (!Object.hasOwn(schemas, method)) throw new Error('Unknown asynchronous method');
    const cmd = { method, input: schemas[method as Method].parse(input) } as Command;
    switch (cmd.method) {
      case 'help': return { instructions, tools: descriptions, mode: 'async' };
      case 'register':
        if (cmd.input.host === 't3') throw new Error('Use self bind in the original T3 Claude Code window');
        return this.register(cmd.input);
      case 'claim': return this.store.transaction(() => this.store.claim(cmd.input.pairingCode));
      case 'list': case 'status': {
        if (cmd.method === 'list' || cmd.input.target) await this.heartbeat();
        return cmd.method === 'list' ? this.store.agents().map(a => this.view(a)) : this.status(cmd.input);
      }
      case 'connect': {
        const a = this.store.authenticate(cmd.input.connectionToken);
        const peer = this.peer(cmd.input.target, a);
        const old = this.store.link(a.agentId);
        if (old && (old.receiver !== peer.agentId || old.noticeId)) throw new Error('Disconnect and acknowledge the existing connection first');
        const connectionId = old?.connectionId ?? randomUUID();
        if (!old) this.store.run('INSERT INTO links VALUES(?,?,?,NULL)', connectionId, a.agentId, peer.agentId);
        return { connectionId, target: peer.name, status: 'connected' };
      }
      case 'unregister': case 'enable': case 'pause': {
        const a = this.store.authenticate(cmd.input.connectionToken);
        if (cmd.method === 'unregister') {
          this.store.transaction(() => this.store.remove(a));
          return { status: 'unregistered' };
        }
        const paused = cmd.method === 'pause';
        this.store.run('UPDATE agents SET paused=? WHERE agentId=?', Number(paused), a.agentId);
        return { name: a.name, paused };
      }
      default: return this.dispatch(cmd);
    }
  }
}
