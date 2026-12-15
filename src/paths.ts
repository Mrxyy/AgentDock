import { mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function locations(home?: string) {
  if (process.platform === 'win32') throw new Error('This MVP currently supports macOS/Linux only');
  const requested = home ?? (process.env.AGENTDOCK_HOME || join(homedir(), '.agentdock'));
  mkdirSync(requested, { recursive: true, mode: 0o700 });
  const info = lstatSync(requested);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('AGENTDOCK_HOME must be a real directory owned by you with mode 700');
  // Canonicalize OS aliases such as /tmp -> /private/tmp on macOS before creating private descendants.
  const dir = realpathSync(requested);
  const socket = join(dir, 'hub.sock');
  if (Buffer.byteLength(socket) > 100) throw new Error('AGENTDOCK_HOME is too long for a Unix socket; choose a shorter path');
  return { dir, socket };
}

export function runtimePaths() { return locations(join(locations().dir, 'async-v7')); }
