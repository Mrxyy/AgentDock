import { execFile } from 'node:child_process';
import { chmodSync, lstatSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { locations } from './paths.js';

// A separate local endpoint, not an MCP tool or a Hub RPC. Only the App's
// Sidecar receives the agentapi environment. Never pass it to the sender.
const run = promisify(execFile);
const input = z.object({
  conversationId: z.string().uuid(),
  message: z.string().min(1).max(24000).regex(/^[^\0]*$/),
}).strict();
const offline = 'Antigravity Sidecar 未连接，未发送。请确认 App 已启动且已启用 AgentDock Sidecar。';
const uncertain = '未确认 agentapi 发送结果。请先检查目标会话，避免重复发送。';
export const sidecarSocket = () => locations(join(locations().dir, 'ag-send')).socket;

export function sidecarManifest(cli: string) {
  return { command: process.execPath, args: [cli, 'antigravity-sidecar'], display_name: 'AgentDock Shell Relay' };
}

export async function startRelay() {
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) throw new Error('请通过 Antigravity App 启动 Sidecar；当前环境缺少 ANTIGRAVITY_LS_ADDRESS。');
  const socket = sidecarSocket();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/send') return void res.writeHead(404).end();
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 160000) return void res.writeHead(413).end();
        chunks.push(chunk);
      }
      const { conversationId, message } = input.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (res.destroyed) return;
      try {
        // Sidecars receive agentapi on PATH. No shell, --as-user, resume, or retry.
        const { stdout } = await run('agentapi', ['send-message', conversationId, message], { timeout: 15000 });
        let response;
        try { response = JSON.parse(stdout); } catch { /* Plain text success is also possible. */ }
        if (response?.error || response?.success === false) return void res.writeHead(502).end();
        res.writeHead(204).end();
      } catch (error) {
        // execFile errors include argv and may include private App output.
        res.writeHead((error as NodeJS.ErrnoException).code === 'ENOENT' ? 503 : 502).end();
      }
    } catch { res.writeHead(400).end(); }
  });
  server.requestTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => { server.off('error', reject); resolve(); });
  });
  try { chmodSync(socket, 0o600); } catch (e) { server.close(); throw e; }
  return server;
}

export async function sendToAntigravity(conversationId?: string, message?: string) {
  const body = input.safeParse({ conversationId, message });
  if (!body.success) throw new Error('Usage: agentdock send <conversation-uuid> <message> (1–24000 characters)');
  const socket = sidecarSocket();
  const stat = lstatSync(socket, { throwIfNoEntry: false });
  if (!stat) throw new Error(offline);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Sidecar socket 不安全，未发送。');
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/send', method: 'POST', agent: false,
      signal: AbortSignal.timeout(20000), headers: { 'Content-Type': 'application/json' } }, res => {
      res.resume();
      if (res.statusCode === 204) resolve();
      else if (res.statusCode === 503) reject(new Error('Sidecar 找不到 agentapi，未发送。'));
      else reject(new Error(uncertain));
    });
    req.on('error', err => reject(new Error(['ENOENT', 'ECONNREFUSED'].includes((err as NodeJS.ErrnoException).code ?? '') ? offline : uncertain)));
    req.end(JSON.stringify(body.data));
  });
  return { status: 'agentapi_exited_ok', conversationId, deliveryVerified: false };
}
