import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claudeFrame, resolveClaudeTarget } from '../src/claude-send.js';

const a = { name: 'A', sessionId: randomUUID(), pid: 1234 };
const b = { name: 'B', sessionId: randomUUID(), pid: 5678 };

test('Claude sender resolves only the explicit live UUID, peer address or unique name', () => {
  const rows = [b, a];
  for (const target of [a.sessionId, 'uds:/tmp/cc-socks/1234.sock', 'name:A']) {
    assert.equal(resolveClaudeTarget(target, rows).sessionId, a.sessionId);
  }
  assert.throws(() => resolveClaudeTarget('name:A', [a, { ...b, name: 'A' }]), /多个/);
  for (const target of [randomUUID(), 'A', 'name:B', 'uds:/tmp/cc-socks/5678.sock', 'uds:/tmp/other/1234.sock']) {
    assert.throws(() => resolveClaudeTarget(target, [a]), /未发送/);
  }
});

test('Claude sender frames multiline messages as a single, uniquely identified local event', () => {
  const message = '你好\n第二行\n{"type":"auth"}';
  const frame = claudeFrame(a.sessionId, message);
  assert.equal(frame.split('\n').length, 2);
  assert(frame.endsWith('\n'));
  const event = JSON.parse(frame);
  assert.equal(event.message.content, `[AgentDock] ${message}`);
  assert.equal(event.session_id, a.sessionId);
  assert.notEqual(event.msg_id, JSON.parse(claudeFrame(a.sessionId, message)).msg_id);
  assert.throws(() => claudeFrame(a.sessionId, '  '));
});
