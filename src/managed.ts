import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { launchCli, type Launcher, type Session } from './cli-session.js';
import { CliLookupError, commands } from './cli-discovery.js';
import { digest, Registry, type Agent } from './registry.js';
import type { Address, Input, CliTarget } from './protocol.js';
import type { Receipt } from './adapters.js';

type Create = Input<'create_and_connect'>;
type Row = { requestId: string; slot: number; owner: string; digest: string; host: CliTarget['host']; name: string;
  state: string; sessionId: string | null; detail: string | null; connectionId: string | null };
type Live = { session: Session; finish: (state: string, reason: string) => void };
const pairing = `这是新建的 AgentDock CLI 会话，仅初始化。仅在本会话用 agentdock_claim 认领上面的配对，私下保留自己的 connectionToken，不输出或转交凭据。成功后仅输出 READY。之后收到 AgentDock request 或 review 时先用自己的凭据和 taskId 调用 agentdock_status，核实任务与 turnId；完成 request 后用 agentdock_reply(kind=final_answer) 回答原发起人，review 按版本复核。不自动回复回信。`;

export class Managed {
  private live = new Map<string, Live>();
  constructor(private db: Registry, private dir: string, private launch: Launcher = launchCli) {}
  get busy() { return this.live.size > 0; }
  shutdown() { for (const item of this.live.values()) item.finish('offline', 'Hub stopped'); }
  private rows(requestId: string) { return this.db.all<Row>('SELECT * FROM cli_sessions WHERE requestId=? ORDER BY slot', requestId); }
  private row(a: Address) { return this.db.one<Row>('SELECT * FROM cli_sessions WHERE host=? AND sessionId=?', a.host, a.sessionId); }
  private key(r: Row) { return `${r.requestId}:${r.slot}`; }
  presence(a: Address) {
    const row = this.row(a);
    if (!row) return;
    const live = this.live.get(this.key(row));
    return !live ? 'offline' : live.session.busy || row.state === 'pairing' ? 'busy' : 'online';
  }
  route(a: Address, body: string): Promise<Receipt> | undefined {
    const row = this.row(a);
    if (!row) return;
    // Never fall back to a desktop adapter for a dead or initializing CLI.
    const live = this.live.get(this.key(row));
    if (live && ['connected','disconnected'].includes(row.state)) {
      const original = this.db.bound(a);
      return live.session.submit(body, () => {
        const current = this.db.bound(a);
        return Boolean(current && !current.paused && original?.agentId === current.agentId);
      });
    }
    return Promise.resolve({ status: 'not_sent', detail: 'Managed CLI unavailable' });
  }
  private attempt(requestId: string) {
    return this.db.one<{attempt: number}>('SELECT attempt FROM cli_retries WHERE requestId=?', requestId)?.attempt ?? 0;
  }
  private taken(name: string) {
    return this.db.named(name) || this.db.reserved(name) || this.db.one('SELECT 1 FROM challenges WHERE name=? AND expires>?', name, Date.now());
  }
  // Never replay an uncertain launch, a paired identity, or a business turn.
  private launchFailure(r: Row) {
    if (r.state !== 'failed' || r.sessionId || r.connectionId || !r.detail) return;
    if (r.detail === `Cannot start ${commands[r.host]}; check installation and PATH`) return 'CLI_SPAWN_FAILED'; // beta.4
    return /^(CLI_NOT_FOUND|CLI_NOT_EXECUTABLE|CLI_SPAWN_FAILED):/.exec(r.detail)?.[1];
  }
  status(owner: string, requestId: string) {
    const rows = this.rows(requestId);
    if (!rows.length || rows[0]!.owner !== owner) throw new Error('Unknown creation for this participant');
    const connections = rows.map(r => {
      const { host, name, state, detail, connectionId } = r;
      const code = this.launchFailure(r);
      return { host, name, transport: 'cli', status: state, ...(detail ? { detail } : {}), ...(connectionId ? { connectionId } : {}),
        ...(code ? { code, retryable: !this.taken(name) } : {}) };
    });
    const retryable = connections.some(c => c.retryable) && !rows.some(r => ['starting','pairing','unknown'].includes(r.state));
    return { requestId, connections, ...(retryable ? { nextRetryAttempt: this.attempt(requestId) + 1,
      nextAction: 'Check agentdock_doctor. Only after user approval retry the identical batch with retryAttempt. Never bypass AgentDock.' } : {}) };
  }
  close(owner: string, target: string) {
    const a = this.db.named(target);
    const r = a && this.row(a);
    const live = r && this.live.get(this.key(r));
    if (!r || r.owner !== owner || !live || !['connected','disconnected'].includes(r.state)) throw new Error('Not a running CLI owned by this caller');
    if (live.session.busy) throw new Error('CLI still processing a turn');
    live.finish('closed', 'Stopped by creator');
    return { name: target, status: 'closed', identityPreserved: true };
  }
  async create(a: Agent, p: Create) {
    const { requestId, cwd, targets } = p;
    const hash = digest(JSON.stringify([cwd, targets]));
    const prior = this.rows(requestId)[0];
    if (prior) {
      if (prior.owner !== a.agentId || prior.digest !== hash) throw new Error('Creation ID conflict');
      const snapshot = this.status(a.agentId, requestId);
      if (!p.retryAttempt || p.retryAttempt <= this.attempt(requestId)) return snapshot;
      if (p.retryAttempt !== snapshot.nextRetryAttempt) throw new Error('Not a retryable attempt; check status with original requestId');
    } else if (p.retryAttempt) throw new Error('Unknown creation; no retry started');
    let root: string;
    try { root = realpathSync(cwd); if (!statSync(root).isDirectory()) throw new Error(); }
    catch { throw new Error('Choose an existing absolute project directory'); }
    this.db.transaction(() => {
      if (p.retryAttempt) {
        // Persist the attempt and reserve only eligible names before any child is spawned.
        this.db.run('INSERT OR REPLACE INTO cli_retries(requestId,attempt) VALUES(?,?)', requestId, p.retryAttempt);
        for (const r of this.rows(requestId)) {
          if (!this.launchFailure(r) || this.taken(r.name)) continue;
          this.db.run("UPDATE cli_sessions SET state='starting', detail=NULL WHERE requestId=? AND slot=?", requestId, r.slot);
        }
        return;
      }
      targets.forEach(({host, name = `${host}-${randomUUID().slice(0,8)}`}, slot) => {
        const taken = this.taken(name);
        this.db.run('INSERT INTO cli_sessions(requestId,slot,owner,digest,host,name,state,detail) VALUES(?,?,?,?,?,?,?,?)',
          requestId, slot, a.agentId, hash, host, name, taken ? 'failed' : 'starting', taken ? 'Name taken' : null);
      });
    });
    const jobs = this.rows(requestId).filter(r => r.state === 'starting').map(r => this.start(r, root, targets[r.slot]!, targets.length === 1));
    // Return early for slow CLIs. Their lifecycle is independent of the HTTP/MCP caller.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(jobs), new Promise<void>(yes => { timer = setTimeout(yes, 15000); })]);
    clearTimeout(timer);
    return this.status(a.agentId, requestId);
  }
  private start(r: Row, cwd: string, target: CliTarget, single: boolean) {
    const key = this.key(r);
    return new Promise<void>(done => {
      let session: Session | undefined, address: Address | undefined, stopped = false, connected = false;
      const timer = setTimeout(() => finish('unknown', 'CLI initialization or pairing timed out; no retry'), 300000);
      const finish = (state: string, reason: string) => {
        if (stopped) return;
        stopped = true; clearTimeout(timer); this.live.delete(key);
        if (address && !connected) this.db.run('DELETE FROM challenges WHERE host=? AND sessionId=? AND name=?', r.host,address.sessionId,r.name);
        this.db.run('UPDATE cli_sessions SET state=?,detail=? WHERE requestId=? AND slot=?', state, reason, r.requestId, r.slot);
        session?.stop(); done();
      };
      const completed = (ok: boolean) => {
        if (stopped || !address) return;
        if (connected) {
          this.db.run('UPDATE cli_sessions SET detail=? WHERE requestId=? AND slot=?', ok ? null : 'CLI turn failed; verify task status', r.requestId, r.slot);
          return;
        }
        const peer = this.db.bound(address);
        if (!ok || !peer || peer.name !== r.name || peer.paused) return finish('failed', 'Pairing not confirmed; check CLI login and AgentDock MCP access');
        try {
          this.db.transaction(() => {
            this.db.agent(r.owner);
            const connectionId = randomUUID();
            const table = single && !this.db.link(r.owner) ? 'links' : 'extra_links';
            this.db.run(`INSERT INTO ${table} VALUES(?,?,?,NULL)`, connectionId, r.owner, peer.agentId);
            this.db.run("UPDATE cli_sessions SET state='connected',connectionId=? WHERE requestId=? AND slot=?", connectionId, r.requestId, r.slot);
          });
          connected = true; clearTimeout(timer); done();
        } catch { finish('failed', 'Could not establish connection'); }
      };
      try {
        session = this.launch({ ...target, name: r.name }, cwd, dirname(this.dir), reason => finish(connected ? 'offline' : 'failed', reason), completed);
        if (stopped) { session.stop(); return; }
        this.live.set(key, { session, finish });
        void session.ready.then(async sessionId => {
          if (stopped) return;
          const dest = { host: r.host, sessionId };
          const code = this.db.transaction(() => {
            if (this.db.bound(dest)) throw new Error('Not a new CLI');
            this.db.run("UPDATE cli_sessions SET sessionId=?,state='pairing' WHERE requestId=? AND slot=?", sessionId, r.requestId, r.slot);
            return this.db.challenge({ ...dest, name: r.name }, true).code;
          });
          address = dest;
          const result = await session!.submit(`[AgentDock pairing] ${r.name} · ${r.host}:${sessionId}\nagentdock_claim(pairingCode="${code}")\n${pairing}`);
          if (result.status !== 'cli_submitted') finish('unknown', 'Pairing write unconfirmed');
        }).catch(() => finish('failed', 'Unable to initialize unique CLI identity'));
      } catch (error) { finish('failed', error instanceof CliLookupError ? error.message : 'Cannot start CLI'); }
    });
  }
}
