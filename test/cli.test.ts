import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

test('CLI documents asynchronous messages and refuses removed native commands', () => {
  const cli = resolve('dist/cli.js');
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0); assert.match(help.stdout, /1\.0\.0-beta/);
  assert(!help.stdout.includes('ONE conversation per bridge'));
  for (const command of ['attach', 'native-check', 'hook']) {
    const result = spawnSync(process.execPath, [cli, command], { encoding: 'utf8' });
    assert.equal(result.status, 1, `${command} must no longer run`);
  }
});
