import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, symlink, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installAntigravityPlugin } from '../src/antigravity-plugin.js';

test('project-only Antigravity plugin uses exact runtime/home and is idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ad-aginstall-'));
  try {
    const cli = join(dir, 'cli.js'); await writeFile(cli, '// fixture');
    const first = await installAntigravityPlugin(dir, cli, join(dir, 'home'));
    assert.equal(first.globalSettingsChanged, false); assert.equal(first.installed, true);
    const mcp = JSON.parse(await readFile(join(first.plugin, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcp.mcpServers.agentdock.args, [await realpath(cli), 'mcp']);
    assert.deepEqual(mcp.mcpServers.agentdock.env, { AGENTDOCK_HOME: join(dir, 'home') });
    assert((await readFile(join(first.plugin, 'rules/AGENTS.md'), 'utf8')).includes('agentdock_agentdock'));
    assert.equal((await installAntigravityPlugin(dir, cli, join(dir, 'home'))).alreadyConfigured, true);
    await writeFile(join(first.plugin, 'plugin.json'), '{"name":"custom-user-plugin"}');
    await assert.rejects(installAntigravityPlugin(dir, cli, join(dir, 'home')), /differs/);
    assert.equal(await readFile(join(first.plugin, 'plugin.json'), 'utf8'), '{"name":"custom-user-plugin"}');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Antigravity setup rejects symlink parents and never writes through them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ad-aginstall-'));
  try {
    const cli = join(dir, 'cli.js'); await writeFile(cli, '// fixture');
    const external = join(dir, 'external'); await mkdir(external);
    await symlink(external, join(dir, '.agents'));
    await assert.rejects(installAntigravityPlugin(dir, cli), /symlink/);
    await assert.rejects(readFile(join(external, 'plugins/agentdock/plugin.json')), /ENOENT/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
