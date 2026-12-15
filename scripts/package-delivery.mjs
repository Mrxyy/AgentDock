#!/usr/bin/env node
// Local artifacts only. Explicit allowlist excludes user state, logs, credentials, Git and node_modules.
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, cp, mkdtemp, rm, writeFile, readdir, lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const out = join(root, 'release'); await mkdir(out, { recursive: true });
// A previous verification belongs to previous archive hashes, never this new build.
await rm(join(out, 'package-verification.json'), { force: true });
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const packed = JSON.parse(execFileSync(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', out], { cwd: root, encoding: 'utf8' }));
const info = packed[0];
if (!info?.files?.some(f => f.path === '.claude-plugin/plugin.json') || !info.files.some(f => f.path === 'dist/cli.js')) throw Error('Package missing runtime/plugin files');
for (const file of info.files) {
  if (/(^|\/)(node_modules|\.git|\.agentdock|release|\.env(?:\..*)?|credentials\.json|terminal\.log)(\/|$)/.test(file.path) || /\.(db|db-wal|db-shm|log)$/.test(file.path)) throw Error('Unexpected private/runtime state in package');
}
const stage = await mkdtemp(join(tmpdir(), 'ad-package-'));
const folder = `agentdock-${pkg.version}`;
const source = join(stage, folder); await mkdir(source);
async function checkTree(path) {
  const s = await lstat(path); if (s.isSymbolicLink()) throw Error('Delivery source must not contain symlinks');
  if (s.isDirectory()) for (const name of await readdir(path)) {
    if (/^(?:\.env(?:\..*)?|credentials\.json|terminal\.log|node_modules|\.git|\.agentdock|release)$/.test(name) || /\.(?:db|db-wal|db-shm|log)$/.test(name)) throw Error('Private/runtime state found in delivery allowlist');
    await checkTree(join(path, name));
  }
}
const sourceArtifact = `agentdock-${pkg.version}-source.tar.gz`;
try {
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'README.md', '.gitignore', '.claude-plugin', 'dist', 'src', 'test', 'skills', 'docs', 'scripts']) {
    await checkTree(join(root, name)); await cp(join(root, name), join(source, name), { recursive: true });
  }
  execFileSync('tar', ['-czf', join(out, sourceArtifact), '-C', stage, folder]);
} finally { await rm(stage, { recursive: true, force: true }); }
const files = [info.filename, sourceArtifact];
const sums = [];
for (const file of files) sums.push(`${createHash('sha256').update(await readFile(join(out, file))).digest('hex')}  ${file}`);
await writeFile(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
await writeFile(join(out, 'delivery.json'), JSON.stringify({ name: pkg.name, version: pkg.version, createdAt: new Date().toISOString(), privateLocalDelivery: true, published: false, files, npmFileCount: info.files.length, node: pkg.engines.node, instructions: 'See docs/DELIVERY.md inside the source archive. Current verification scope is recorded in docs/verification-async.md; MCP process tests do not establish desktop model acceptance.' }, null, 2));
console.log(JSON.stringify({ directory: resolve(out), files: [...files, 'SHA256SUMS', 'delivery.json'] }, null, 2));
