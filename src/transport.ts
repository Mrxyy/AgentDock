import http from 'node:http';
import { chmodSync } from 'node:fs';
import { ZodError } from 'zod';
import type { AsyncHub } from './async-hub.js';
import { locations } from './paths.js';
import { VERSION } from './protocol.js';
import type { Sender } from './adapters.js';

export async function startHub(options: { idleTimeoutMs?: number; home: string; sender?: Sender }) {
  const { AsyncHub } = await import('./async-hub.js');
  const paths = locations(options.home);
  if (options.idleTimeoutMs !== undefined && (!Number.isFinite(options.idleTimeoutMs) || options.idleTimeoutMs <= 0)) throw new Error('Invalid managed Hub idle timeout');
  let lastActivity = Date.now();
  let active = 0;
  let hub: AsyncHub;
  let stopping = false;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (stopping) return void res.writeHead(503).end('{}');
    lastActivity = Date.now(); active++;
    try {
      if (req.method === 'GET' && req.url === '/health') {
        res.end(JSON.stringify({ service: 'agentdock', protocol: 7, version: VERSION, busy: hub.busy, asyncTasks: 1, t3Local: true, managedCli: true, pid: process.pid, managed: options.idleTimeoutMs !== undefined })); return;
      }
      if (req.method !== 'POST' || req.url !== '/rpc' || req.headers.host !== 'localhost' || req.headers['content-type'] !== 'application/json') return void res.writeHead(404).end('{}');
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return void res.writeHead(413).end(JSON.stringify({ error: 'Request too large' }));
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof body?.method !== 'string') throw new Error('Expected method');
      // Once submitted, cancelling the calling MCP must not destroy the binding or replay work.
      const result = await hub.call(body.method, body.input);
      if (!res.destroyed) res.end(JSON.stringify({ result }));
    } catch (error) {
      let message = 'Invalid RPC request';
      if (error instanceof ZodError) message = 'Invalid fields: ' + error.issues.map(i => i.path.join('.') || 'input').join(', ');
      else if (error instanceof Error && !(error instanceof SyntaxError)) message = error.message;
      if (!res.destroyed) res.writeHead(400).end(JSON.stringify({ error: message }));
    } finally { active--; lastActivity = Date.now(); }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  // Acquire the socket before recovering unfinished submissions. A second starter must not touch a live DB.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socket, () => { server.off('error', reject); resolve(); });
  });
  try {
    chmodSync(paths.socket, 0o600);
    hub = new AsyncHub(paths.dir, options.sender);
  } catch (error) { server.close(); throw error; }
  const heartbeat = setInterval(() => { void hub.heartbeat().catch(() => {}); }, 30000);
  heartbeat.unref();
  let closePromise: Promise<void> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let finishClosed!: () => void;
  const closed = new Promise<void>(resolve => { finishClosed = resolve; });
  const close = () => closePromise ??= (async () => {
    stopping = true;
    clearInterval(idle); clearInterval(heartbeat);
    // Keep ownership of the socket until all in-flight native writes settle.
    while (active) await new Promise(resolve => setTimeout(resolve, 20));
    await hub.close();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    finishClosed();
  })();
  if (options.idleTimeoutMs !== undefined) {
    idle = setInterval(() => {
      if (!active && !hub.busy && Date.now() - lastActivity >= options.idleTimeoutMs!) void close().catch(() => {});
    }, Math.min(10000, Math.max(10, options.idleTimeoutMs / 2)));
    idle.unref();
  }
  return { socket: paths.socket, close, closed };
}

export function rpc(socket: string, method: string, input: unknown, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/rpc', method: 'POST', agent: false, signal,
      headers: { 'Content-Type': 'application/json', Host: 'localhost' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200) reject(new Error(body.error || 'Hub request failed'));
          else resolve(body.result);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(25000, () => req.destroy(new Error('Hub timed out; result unknown. Check status, do not resend.')));
    req.on('error', reject);
    req.end(JSON.stringify({ method, input }));
  });
}
