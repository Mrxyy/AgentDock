// Build a public tarball from the project README. Never publish or copy local state here.
import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'release', 'npm');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const { name, version, description, type, engines, bin, dependencies, repository } = pkg;
const readme = await readFile(join(root, 'README.md'), 'utf8');
const images = [...new Set([...readme.matchAll(/\((docs\/images\/[\w.-]+\.(?:png|gif|svg))\)/g)].map(m => m[1]))];
if (!images.length || !readme.includes(`${name}@${version}`)) throw Error('Missing README images or stale npx version');
const files = [
  ...(await readdir(join(root, 'dist'))).filter(f => /^[\w-]+\.js$/.test(f)).map(f => `dist/${f}`),
  '.claude-plugin/plugin.json', 'skills/connect/SKILL.md', 'docs/DELIVERY.md', 'docs/verification-async.md', ...images
];
if (!files.includes(bin.agentdock)) throw Error('Build AgentDock before packing');
const stage = await mkdtemp(join(tmpdir(), 'agentdock-npm-'));
try {
  for (const path of files) {
    const src = join(root, path);
    if (!(await lstat(src)).isFile()) throw Error(`Not a regular file: ${path}`);
    await mkdir(dirname(join(stage, path)), { recursive: true });
    await copyFile(src, join(stage, path));
  }
  // npmjs.com cannot resolve repo-relative paths. Serve the exact files from this package version.
  const cdn = `https://cdn.jsdelivr.net/npm/${name}@${version}/`;
  const page = readme.replace(/\(docs\//g, `(${cdn}docs/`);
  await writeFile(join(stage, 'README.md'), page);
  await writeFile(join(stage, 'package.json'), JSON.stringify({
    name, version, description, type, engines, bin, dependencies, repository, files,
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' }
  }, null, 2) + '\n');
  await mkdir(out, { recursive: true });
  const [info] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', out], { cwd: stage, encoding: 'utf8' }));
  const expected = new Set([...files, 'README.md', 'package.json']);
  if (!info.files.every(f => expected.delete(f.path)) || expected.size) throw Error('Unexpected package contents');
  console.log(`${info.filename}: ${info.files.length} files, ${images.length} README images, ${info.integrity}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
