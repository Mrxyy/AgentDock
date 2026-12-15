import { instructions, VERSION } from './protocol.js';
import { mkdir, lstat, realpath, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Explicit project-only installation. Never edits ~/.gemini or the client's settings. */
export async function installAntigravityPlugin(project: string, cli: string, home?: string) {
  const root = await realpath(resolve(project));
  if (!(await lstat(root)).isDirectory()) throw new Error('Project must be an existing directory');
  const runtime = await realpath(resolve(cli));
  if (!(await lstat(runtime)).isFile()) throw new Error('Build AgentDock before installing the project plugin');
  const plugin = join(root, '.agents', 'plugins', 'agentdock');
  const rules = 'MCP server agentdock_agentdock; tool prefix agentdock_. ' + instructions;
  const files = new Map([
    ['plugin.json', JSON.stringify({ name: 'agentdock', version: VERSION, description: 'Project-local opt-in original-conversation AgentDock bridge' }, null, 2) + '\n'],
    ['mcp_config.json', JSON.stringify({ mcpServers: { agentdock: { command: process.execPath, args: [runtime, 'mcp'], ...(home ? { env: { AGENTDOCK_HOME: resolve(home) } } : {}) } } }, null, 2) + '\n'],
    ['rules/AGENTS.md', rules + '\n'],
  ]);
  // Reject redirected parents rather than writing into another directory via symlinks.
  for (const path of [join(root, '.agents'), join(root, '.agents', 'plugins')]) {
    await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Project plugin parent must be a real directory, not a symlink');
  }
  try { await mkdir(plugin, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = await lstat(plugin);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Refusing an existing redirected plugin');
    for (const [name, content] of files) {
      const path = join(plugin, name);
      // Check the nested rules directory too before reading existing files.
      if (name.includes('/') && !(await lstat(join(plugin, 'rules'))).isDirectory()) throw new Error('Existing plugin has unsafe rules directory');
      if (name.includes('/') && (await lstat(join(plugin, 'rules'))).isSymbolicLink()) throw new Error('Existing plugin has unsafe rules directory');
      const s = await lstat(path);
      if (!s.isFile() || s.isSymbolicLink() || s.size > 65536 || await readFile(path, 'utf8') !== content) throw new Error('Existing AgentDock plugin differs; inspect it before replacing. No files overwritten.');
    }
    return { plugin, installed: false, alreadyConfigured: true, globalSettingsChanged: false };
  }
  await mkdir(join(plugin, 'rules'), { mode: 0o700 });
  for (const [name, content] of files) await writeFile(join(plugin, name), content, { flag: 'wx', mode: 0o600 });
  return { plugin, installed: true, alreadyConfigured: false, globalSettingsChanged: false };
}
