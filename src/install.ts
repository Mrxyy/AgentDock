import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { installAntigravityPlugin } from './antigravity-plugin.js';
import { sidecarManifest } from './antigravity-relay.js';

export function configs(cli: string) {
  const env = process.env.AGENTDOCK_HOME ? { AGENTDOCK_HOME: resolve(process.env.AGENTDOCK_HOME) } : undefined;
  const server = { command: process.execPath, args: [cli, 'mcp'], env };
  const codex = `[mcp_servers.agentdock]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n` +
    (env ? `env = { AGENTDOCK_HOME = ${JSON.stringify(env.AGENTDOCK_HOME)} }\n` : '');
  return { codex, claude: { mcpServers: { agentdock: server } }, antigravitySidecar: sidecarManifest(cli) };
}

// Never merge or replace user configuration implicitly. Preview the snippets with `install`.
export async function install(project: string, cli: string) {
  const root = await realpath(project);
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected project directory');
  const conf = configs(cli);
  const codex = join(root, '.codex');
  await mkdir(codex, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
  if (!(await lstat(codex)).isDirectory()) throw new Error('Unsafe .codex directory');
  const files = [
    [join(root, '.mcp.json'), JSON.stringify(conf.claude, null, 2) + '\n'],
    [join(codex, 'config.toml'), conf.codex]
  ] as const;
  const missing = [];
  for (const [path, data] of files) {
    const stat = await lstat(path).catch(err => { if (err.code !== 'ENOENT') throw err; });
    if (!stat) missing.push({ path, data });
    else if (!stat.isFile() || stat.size > 65536 || await readFile(path, 'utf8') !== data) throw new Error(`${path} already exists; merge the output of agentdock install manually.`);
  }
  const plugin = await installAntigravityPlugin(root, cli, process.env.AGENTDOCK_HOME);
  for (const { path, data } of missing) await writeFile(path, data, { flag: 'wx', mode: 0o600 });
  return { plugin, created: missing.map(f => f.path), globalSettingsChanged: false, antigravitySidecar: 'Requires separate host enablement. See antigravity-sidecar-config.' };
}
