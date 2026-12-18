import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { CliTarget } from './protocol.js';

export const commands = { codex: 'codex', 'claude-code': 'claude', antigravity: 'agy' } as const;
type Host = CliTarget['host'];

// Resolve on each launch: installing a CLI in a known directory must not require a Hub restart.
// Never source shell profiles, use the requested cwd, or take executables from RPC arguments.
export function searchDirs(path = process.env.PATH ?? '', home = homedir()) {
  const dirs = [...path.split(':'), ...['.local/bin', '.bun/bin', '.npm-global/bin', '.volta/bin'].map(d => join(home, d)),
    dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set(dirs.filter(d => isAbsolute(d) && !d.includes(':') && !/\/node_modules\/\.bin\/?$/.test(d)))];
}

export function discover(host: Host, dirs = searchDirs()) {
  const command = commands[host];
  let blocked = false;
  for (const dir of dirs) {
    const executable = join(dir, command);
    try {
      const file = statSync(executable);
      blocked = true;
      if (!file.isFile() || (file.mode & 0o002) || (statSync(dir).mode & 0o002)) continue;
      // Allow installation symlinks (e.g. ~/.local/bin/claude), preserving argv[0].
      const target = realpathSync(executable);
      if ((statSync(dirname(target)).mode & 0o002) || (file.uid !== process.getuid?.() && file.uid !== 0)) continue;
      accessSync(executable, constants.X_OK);
      return { host, command, executable, status: 'found' as const };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES') blocked = true;
    }
  }
  return { host, command, status: blocked ? 'CLI_NOT_EXECUTABLE' as const : 'CLI_NOT_FOUND' as const };
}

export class CliLookupError extends Error {
  readonly code = 'ENOENT';
}

export function resolveCli(host: Host) {
  const dirs = searchDirs();
  const result = discover(host, dirs);
  if (!result.executable) throw new CliLookupError(`${result.status}: ${result.command}; check installation and permissions with agentdock_doctor`);
  return { executable: result.executable, PATH: dirs.join(':') };
}

export function cliReport() {
  return (Object.keys(commands) as Host[]).map(host => discover(host));
}
