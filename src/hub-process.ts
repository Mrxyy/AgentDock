import http from 'node:http';
import { spawn } from 'node:child_process';
import { lstatSync, openSync, closeSync, writeFileSync, readFileSync, unlinkSync, constants, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface HubHealth { service: 'agentdock'; protocol: 7; pid: number; managed: boolean; asyncTasks: 1; t3Local?: boolean; managedCli?: boolean; version?: string; busy?: boolean }

/** Private Unix health check. No registration, credentials, or user content. */
export function hubHealth(socket: string): Promise<HubHealth> {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath: socket, path: '/health', agent: false }, res => {
      let text = '';
      res.on('data', chunk => {
        text += chunk;
        if (Buffer.byteLength(text) > 4096) req.destroy(new Error('Unexpected service on AgentDock socket'));
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const value = JSON.parse(text);
          if (res.statusCode !== 200 || value.service !== 'agentdock' || value.protocol !== 7 || value.asyncTasks !== 1 || !Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.managed !== 'boolean') throw new Error('Unexpected or incompatible service on AgentDock socket');
          resolve(value);
        } catch { reject(new Error('Unexpected or incompatible service on AgentDock socket')); }
      });
    });
    req.setTimeout(500, () => req.destroy(new Error('AgentDock health check timed out')));
    const deadline = setTimeout(() => req.destroy(new Error('AgentDock health check timed out')), 1000);
    req.once('close', () => clearTimeout(deadline));
    req.on('error', reject);
  });
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
function privateEntry(info: Stats) { return info.uid === process.getuid?.() && !(info.mode & 0o077); }
function inspect(file: string) { try { return lstatSync(file); } catch (e) { if (errorCode(e) === 'ENOENT') return undefined; throw e; } }
function removeSame(file: string, expected: Stats) {
  const current = inspect(file);
  if (current && !sameFile(current, expected)) return false;
  if (current) unlinkSync(file);
  return true;
}

/** Serialize current-version starters. Never break a live owner's lock. */
async function startupLock(dir: string, deadline: number): Promise<() => void> {
  const file = join(dir, 'hub-start.lock');
  while (Date.now() < deadline) {
    let fd: number;
    try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      const info = inspect(file);
      if (!info) continue;
      if (!info.isFile() || !privateEntry(info)) throw new Error('Unsafe AgentDock startup lock; left untouched');
      let pid: unknown;
      try { pid = JSON.parse(readFileSync(file, 'utf8')).pid; } catch { /* An owner may still be writing its lock. */ }
      if (Number.isSafeInteger(pid) && (pid as number) > 0) {
        try { process.kill(pid as number, 0); }
        catch (failure) {
          if (errorCode(failure) === 'ESRCH') { removeSame(file, info); continue; }
          // EPERM is not proof that a process is dead.
        }
      }
      await delay(50); continue;
    }
    const info = lstatSync(file);
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid })); }
    catch (error) { closeSync(fd); removeSame(file, info); throw error; }
    return () => { closeSync(fd); removeSame(file, info); };
  }
  throw new Error('AgentDock startup lock is busy or incomplete; no live process or socket was removed');
}

/** Reuse a healthy Hub, or safely recover our refused private socket before spawning. */
export async function ensureHub(paths: { dir: string; socket: string }, cli: string, timeoutMs = 10000): Promise<HubHealth> {
  const dir = lstatSync(paths.dir);
  if (!dir.isDirectory() || !privateEntry(dir) || resolve(paths.socket) !== join(resolve(paths.dir), 'hub.sock')) throw new Error('Unsafe AgentDock runtime directory or socket path');
  const initialSocket = inspect(paths.socket);
  if (initialSocket && (!initialSocket.isSocket() || !privateEntry(initialSocket))) throw new Error('AgentDock path is not a private owned socket; left untouched');
  try { return await hubHealth(paths.socket); }
  catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(errorCode(error) ?? '')) throw new Error('AgentDock Hub is not ready or incompatible; existing socket was left untouched');
  }
  const deadline = Date.now() + timeoutMs;
  const unlock = await startupLock(paths.dir, deadline);
  try {
    // A preceding starter may have finished while we waited for the lock.
    try { return await hubHealth(paths.socket); }
    catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw new Error('AgentDock Hub is not ready or incompatible; existing socket was left untouched');
      if (code === 'ECONNREFUSED') {
        const stale = inspect(paths.socket);
        if (!stale?.isSocket() || !privateEntry(stale)) throw new Error('Refused AgentDock path is not a private owned socket; left untouched');
        for (let i = 0; i < 5; i++) {
          await delay(50);
          try { return await hubHealth(paths.socket); }
          catch (retry) {
            if (errorCode(retry) === 'ENOENT') break;
            if (errorCode(retry) !== 'ECONNREFUSED') throw new Error('Socket became responsive or incompatible; left untouched');
          }
        }
        // Only our unchanged private socket, repeatedly proven to have no listener.
        if (!removeSame(paths.socket, stale)) throw new Error('AgentDock socket changed during recovery; left untouched');
      }
    }
    try { if (!lstatSync(cli).isFile()) throw new Error('missing'); }
    catch { throw new Error('Build AgentDock first: npm run build (compiled Hub entrypoint is missing)'); }
    const env: Record<string, string> = { AGENTDOCK_HOME: dirname(paths.dir), AGENTDOCK_HUB_DIR: paths.dir };
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'CODEX_HOME', 'T3CODE_CLI_PATH', 'T3CODE_HOME']) if (process.env[key]) env[key] = process.env[key]!;
    const child = spawn(process.execPath, [cli, 'hub', '--managed'], { detached: true, stdio: 'ignore', env });
    let spawnFailed = false;
    child.on('error', () => { spawnFailed = true; }); child.unref();
    while (Date.now() < deadline && !spawnFailed) {
      try { return await hubHealth(paths.socket); } catch { /* Wait only for the child we just started. */ }
      await delay(50);
    }
    throw new Error('AgentDock could not auto-start its private Hub. Check runtime installation and private directory permissions');
  } finally { unlock(); }
}
