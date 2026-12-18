import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, Input } from './protocol.js';
import { taskView, type Task } from './tasks.js';
import type { Receipt } from './adapters.js';

export type Agent = Address & { agentId: string; name: string; paused: number };
export type Link = { connectionId: string; caller: string; receiver: string; noticeId: string | null };
export type Delivery = { messageId: string; author: string; recipient: string; digest: string; taskId: string | null; receipt: string; event: string };
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('hex');

// Only this Hub writes the private DB. No payloads, raw credentials, host logs or chat transcripts.
export class Registry {
  private db: DatabaseSync;
  constructor(dir: string) {
    const file = join(dir, 'registry.db');
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const s = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (s && (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o077))) throw new Error('Unsafe registry file');
    }
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS agents (
        agentId TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, sessionId TEXT NOT NULL,
        credential TEXT NOT NULL UNIQUE, paused INTEGER DEFAULT 0, UNIQUE(host, sessionId));
      CREATE TABLE IF NOT EXISTS challenges (
        code TEXT PRIMARY KEY, host TEXT, sessionId TEXT, name TEXT UNIQUE, expires INTEGER, UNIQUE(host,sessionId));
      CREATE TABLE IF NOT EXISTS links (
        connectionId TEXT PRIMARY KEY, caller TEXT UNIQUE, receiver TEXT, noticeId TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS extra_links (
        connectionId TEXT PRIMARY KEY, caller TEXT, receiver TEXT, noticeId TEXT UNIQUE, UNIQUE(caller, receiver));
      CREATE TABLE IF NOT EXISTS cli_sessions (
        requestId TEXT, slot INTEGER, owner TEXT NOT NULL, digest TEXT NOT NULL, host TEXT NOT NULL,
        name TEXT NOT NULL, sessionId TEXT, state TEXT NOT NULL, detail TEXT, connectionId TEXT,
        PRIMARY KEY(requestId,slot), UNIQUE(host,sessionId));
      CREATE TABLE IF NOT EXISTS cli_retries (requestId TEXT PRIMARY KEY, attempt INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS cli_reservations ON cli_sessions(name) WHERE state IN ('starting','pairing');
      DELETE FROM challenges WHERE EXISTS (SELECT 1 FROM cli_sessions AS s WHERE s.state='pairing' AND s.host=challenges.host AND s.sessionId=challenges.sessionId AND s.name=challenges.name);
      UPDATE cli_sessions SET state='offline',detail='Hub restarted; original CLI unavailable' WHERE state IN ('starting','pairing','connected','disconnected');
      CREATE TABLE IF NOT EXISTS tasks (
        taskId TEXT PRIMARY KEY, caller TEXT, receiver TEXT, data TEXT NOT NULL, updated INTEGER);
      CREATE TABLE IF NOT EXISTS deliveries (
        messageId TEXT PRIMARY KEY, author TEXT, recipient TEXT, digest TEXT, taskId TEXT, event TEXT, receipt TEXT, created INTEGER);
      CREATE INDEX IF NOT EXISTS history ON deliveries(taskId);
    `);
    // A process may have died on either side of the host call. Never replay it.
    this.run(`UPDATE deliveries SET receipt=? WHERE json_extract(receipt,'$.status')='submitted'`, JSON.stringify({ status: 'unknown', detail: 'Hub restarted; verify before resending' }));
  }
  close() { this.db.close(); }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
  one<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined; }
  all<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as T[]; }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  reserved(name: string) { return this.one("SELECT 1 FROM cli_sessions WHERE name=? AND state IN ('starting','pairing')", name); }
  agents() { return this.all<Agent>('SELECT agentId,name,host,sessionId,paused FROM agents ORDER BY name'); }
  named(name: string) { return this.one<Agent>('SELECT agentId,name,host,sessionId,paused FROM agents WHERE name=?', name); }
  bound(a: Address) { return this.one<Agent>('SELECT agentId,name,host,sessionId,paused FROM agents WHERE host=? AND sessionId=?', a.host, a.sessionId); }
  agent(agentId: string) {
    const a = this.one<Agent>('SELECT agentId,name,host,sessionId,paused FROM agents WHERE agentId=?', agentId);
    if (!a) throw new Error('Peer is no longer registered');
    return a;
  }
  authenticate(token: string) {
    const a = this.one<Agent>('SELECT agentId,name,host,sessionId,paused FROM agents WHERE credential=?', digest(token));
    if (!a) throw new Error('Invalid conversation credential');
    return a;
  }
  // Only callable after a private, local proof has been verified by the Hub.
  bindT3(threadId: string, requested: string | undefined, create: boolean, tokenFor: (agentId: string) => string) {
    const existing = this.bound({ host: 't3', sessionId: threadId });
    if (existing) {
      if (requested && existing.name !== requested) throw new Error(`Already bound as ${existing.name}`);
      this.authenticate(tokenFor(existing.agentId));
      return { name: existing.name, agentId: existing.agentId, created: false };
    }
    if (!create) throw new Error('Run self bind or self connect in this T3 chat first');
    const agentId = randomUUID();
    const name = requested ?? `t3-${agentId.slice(0, 8)}`;
    if (this.reserved(name) || this.named(name) || this.one('SELECT 1 FROM challenges WHERE name=? AND expires>?', name, Date.now())) throw new Error('Name taken; choose another name');
    this.run('INSERT INTO agents(agentId,name,host,sessionId,credential) VALUES(?,?,?,?,?)', agentId, name, 't3', threadId, digest(tokenFor(agentId)));
    return { name, agentId, created: true };
  }
  // The initiating process never receives the challenge or the target capability.
  challenge(input: Input<'register'>, managed = false) {
    const known = this.bound(input);
    if (known && input.name && known.name !== input.name) throw new Error(`This original conversation is already bound to ${known.name}`);
    if (known && !input.recover) return { name: known.name, code: null };
    const name = known?.name ?? input.name ?? `${input.host}-${randomUUID().slice(0, 8)}`;
    if (!known && (this.named(name) || (!managed && this.reserved(name)))) throw new Error('Name taken; choose another name');
    this.run('DELETE FROM challenges WHERE expires<=?', Date.now());
    const code = secret();
    const written = this.run('INSERT OR IGNORE INTO challenges VALUES(?,?,?,?,?)', digest(code), input.host, input.sessionId, name, Date.now() + 300000);
    if (!written.changes) throw new Error('Pairing already pending for this name or session; check the original window');
    return { name, code };
  }
  claim(code: string) {
    const c = this.one<Address & { name: string }>('DELETE FROM challenges WHERE code=? AND expires>? RETURNING name,host,sessionId', digest(code), Date.now());
    if (!c) throw new Error('Invalid or expired pairing code');
    const token = secret();
    this.run(`INSERT INTO agents(agentId,name,host,sessionId,credential) VALUES(?,?,?,?,?)
      ON CONFLICT(host,sessionId) DO UPDATE SET credential=excluded.credential`, randomUUID(), c.name, c.host, c.sessionId, digest(token));
    const agent = this.authenticate(token);
    return { name: agent.name, agentId: agent.agentId, paused: !!agent.paused, connectionToken: token };
  }
  remove(a: Agent) {
    this.run('DELETE FROM challenges WHERE host=? AND sessionId=?', a.host, a.sessionId);
    this.run('DELETE FROM links WHERE caller=? OR receiver=?', a.agentId, a.agentId);
    this.run('DELETE FROM extra_links WHERE caller=? OR receiver=?', a.agentId, a.agentId);
    this.run(`UPDATE tasks SET data=json_set(data,'$.state','cancelled') WHERE (caller=? OR receiver=?)
      AND json_extract(data,'$.state') NOT IN ('approved','answered','failed','rejected')`, a.agentId, a.agentId);
    this.run('DELETE FROM agents WHERE agentId=?', a.agentId);
  }
  link(caller: string) { return this.one<Link>('SELECT * FROM links WHERE caller=?', caller); }
  task(id: string, actor: string): Task {
    const row = this.one<{data: string}>('SELECT data FROM tasks WHERE taskId=? AND (caller=? OR receiver=?)', id, actor, actor);
    if (!row) throw new Error('Unknown task for this participant');
    return JSON.parse(row.data);
  }
  recent(actor: string) {
    return this.all<{ data: string }>('SELECT data FROM tasks WHERE caller=? OR receiver=? ORDER BY updated DESC, rowid DESC LIMIT 30', actor, actor)
      .map(row => { const t: Task = JSON.parse(row.data); return { ...taskView(t), role: t.caller === actor ? 'caller' : 'receiver' }; });
  }
  save(t: Task) {
    this.run(`INSERT INTO tasks VALUES(?,?,?,?,?) ON CONFLICT(taskId) DO UPDATE SET data=excluded.data, updated=excluded.updated`, t.taskId, t.caller, t.receiver, JSON.stringify(t), Date.now());
  }
  delivery(id: string) { return this.one<Delivery>('SELECT * FROM deliveries WHERE messageId=?', id); }
  record(id: string, author: string, recipient: string, hash: string, taskId: string | undefined, event: object, receipt: object) {
    this.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?)', id, author, recipient, hash, taskId ?? null, JSON.stringify(event), JSON.stringify(receipt), Date.now());
  }
  finish(id: string, receipt: Receipt) { this.run('UPDATE deliveries SET receipt=? WHERE messageId=?', JSON.stringify(receipt), id); }
  history(taskId: string) {
    return this.all<Pick<Delivery, 'messageId' | 'event' | 'receipt'> & { created: number }>('SELECT messageId,event,receipt,created FROM deliveries WHERE taskId=? ORDER BY rowid DESC LIMIT 30', taskId)
      .map(d => ({ ...d, event: JSON.parse(d.event), receipt: JSON.parse(d.receipt) }));
  }
}
