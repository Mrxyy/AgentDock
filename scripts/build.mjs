import { rmSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
try {
  if (lstatSync(dist).isSymbolicLink()) throw new Error('Refusing to clean a symlinked dist directory');
  rmSync(dist, { recursive: true });
} catch (error) { if (error.code !== 'ENOENT') throw error; }
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc')], { cwd: root, stdio: 'inherit' });
