import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { contextSettings } from './context.ts';
import { executeRun } from './journal.ts';
import { readUsage } from './runtime.ts';
import { withRuntime } from './session.ts';
import { lockRunner, Store, type Run } from './store.ts';

type Payload = Record<string, unknown>;
const command = promisify(execFile);
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function objectBody(request: IncomingMessage): Promise<Payload> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new RequestError(415, 'Expected JSON');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 65_536) throw new RequestError(413, 'Request too large');
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError(400, 'Invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'Expected a JSON object');
  return body as Payload;
}

function field(body: Payload, key: string, limit: number, fallback?: string) {
  const value = body[key] ?? fallback;
  if (typeof value !== 'string' || value.length > limit || (!value.trim() && fallback === undefined)) {
    throw new RequestError(400, `Invalid ${key}`);
  }
  return value.trim();
}

async function gitRoot(path: string) {
  try {
    const { stdout } = await command('git', ['-C', await realpath(path), 'rev-parse', '--show-toplevel']);
    return realpath(stdout.trim());
  } catch {
    throw new RequestError(400, 'Choose a local Git repository path.');
  }
}

function displayEvent(event: Payload) {
  const method = event.method;
  const params = event.params as Payload | undefined;
  const item = params?.item as Payload | undefined;
  const turn = params?.turn as Payload | undefined;
  if (method === 'thread/start' || method === 'thread/resume') {
    return { method, data: { threadId: event.threadId, model: event.model } };
  }
  if (method === 'context/usage' || method === 'context/compactionCompleted' || method === 'context/rotationCompleted') {
    return { method, data: { threadId: event.threadId, turnId: event.turnId,
      usage: event.usage, compactions: event.compactions, previousThreadId: event.previousThreadId } };
  }
  if (method === 'thread/tokenUsage/updated') {
    return { method, data: { threadId: params?.threadId, turnId: params?.turnId,
      usage: readUsage({ method, params }) } };
  }
  if (method === 'turn/started' || method === 'turn/completed') {
    return { method, data: { threadId: params?.threadId, turnId: turn?.id, status: turn?.status } };
  }
  if (method === 'item/completed' && item?.type === 'commandExecution') {
    return { method: 'command/result', data: { status: item.status, exitCode: item.exitCode, threadId: params?.threadId } };
  }
  return null;
}

async function start() {
  const directory = resolve(process.env.WORKSPACE_STATE ?? '.workspace-state');
  const port = Number(process.env.WORKSPACE_PORT ?? '4174');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid WORKSPACE_PORT');
  const origin = `http://127.0.0.1:${port}`;
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new Store(await realpath(directory));
  if (process.env.WORKSPACE_PROJECT) store.register(await gitRoot(process.env.WORKSPACE_PROJECT));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  let active: { id: string; pause: boolean; abort: AbortController } | undefined;

  function broadcast(value: object) {
    const message = JSON.stringify(value);
    for (const socket of sockets.clients) {
      if (socket.bufferedAmount > 256_000) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }
  }

  function launch(run: Run) {
    if (active) throw new RequestError(409, 'A task is already executing.');
    let unlock: () => void;
    try { unlock = lockRunner(directory); }
    catch { throw new RequestError(409, 'The workspace is already running a task.'); }
    const job = { id: run.id, pause: false, abort: new AbortController() };
    active = job;
    store.setStatus(run.id, 'running');
    const log = (value: object) => {
      const event = value as Payload;
      if (event.method === 'item/agentMessage/delta') {
        const params = event.params as Payload;
        if (typeof params.delta === 'string') {
          broadcast({ type: 'delta', runId: run.id, turnId: params.turnId, text: params.delta.slice(0, 4000) });
        }
        return;
      }
      const entry = displayEvent(event);
      if (entry) store.recordEvent(run.id, entry.method, entry.data);
    };
    void withRuntime(run.cwd, true, runtime => executeRun(store, run, runtime, log, () => job.pause),
      log, run.model, job.abort.signal).catch(error => {
      if (store.run(run.id).status !== 'needs_review') {
        store.setStatus(run.id, 'needs_review', String(error.message ?? error).slice(0, 300));
      }
    }).finally(() => {
      active = undefined;
      unlock();
    });
  }

  function json(response: ServerResponse, status: number, data: unknown) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ws://127.0.0.1:${port}; frame-ancestors 'none'`);
    try {
      if (request.headers.host !== `127.0.0.1:${port}` || (request.headers.origin && request.headers.origin !== origin)) {
        throw new RequestError(403, 'Local dashboard origin required.');
      }
      const url = new URL(request.url ?? '/', origin);
      if (url.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
      const path = url.pathname;
      if (request.method === 'GET' && path === '/api/state') {
        return json(response, 200, { ...store.dashboard(), activeId: active?.id, pausing: active?.pause, sequence: store.sequence() });
      }
      const match = /^\/api\/runs\/([\da-f-]{36})(?:\/(pause|resume|approve|reject))?$/.exec(path);
      if (match) {
        const [, id, action] = match;
        let run: Run;
        try { run = store.run(id); } catch { throw new RequestError(404, 'Task not found.'); }
        if (request.method === 'GET' && !action) return json(response, 200, store.dashboardRun(id));
        if (request.method === 'POST' && action) {
          if (request.headers.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
          await objectBody(request);
          if (action === 'pause') {
            if (active?.id !== id) throw new RequestError(409, 'Task is not running in this dashboard.');
            active.pause = true;
            store.recordEvent(id, 'run/pauseRequested', {});
          } else if (action === 'approve' || action === 'reject') {
            if (!store.resolveApproval(id, action === 'approve')) throw new RequestError(409, 'Task is not awaiting approval.');
          } else {
            if (!['ready', 'paused', 'needs_review', 'running'].includes(run.status)) {
              throw new RequestError(409, 'This task cannot be resumed.');
            }
            launch(run);
          }
          return json(response, 202, { id });
        }
      }
      if (request.method === 'POST' && path.startsWith('/api/')) {
        if (request.headers.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
        const body = await objectBody(request);
        if (path === '/api/projects') {
          const cwd = await gitRoot(field(body, 'cwd', 4096));
          store.register(cwd);
          broadcast({ type: 'changed', sequence: store.sequence() });
          return json(response, 201, { cwd });
        }
        if (path === '/api/runs') {
          const cwd = field(body, 'cwd', 4096);
          if (!store.dashboard().projects.includes(cwd)) throw new RequestError(400, 'Register the project first.');
          const goal = field(body, 'goal', 20_000);
          const followUp = field(body, 'followUp', 15_000, '');
          const agentName = field(body, 'agentName', 60, 'Codex') || 'Codex';
          const role = field(body, 'role', 30, 'Developer') || 'Developer';
          const model = field(body, 'model', 100, '') || undefined;
          let settings;
          try { settings = contextSettings(field(body, 'threshold', 10, '40'), field(body, 'maxCompactions', 10, '5')); }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          const run = store.createRun(cwd, followUp ? [goal, followUp] : [goal], settings,
            { agentName, role, model }, body.approval === true);
          return json(response, 201, { id: run.id });
        }
      }
      if (path.startsWith('/api/') || request.method !== 'GET') throw new RequestError(404, 'Not found.');
      const file = path === '/' ? join(dist, 'index.html') : resolve(dist, '.' + path);
      const contentType = contentTypes[extname(file)];
      if (!contentType || !file.startsWith(resolve(dist) + sep)) throw new RequestError(404, 'Not found.');
      let bytes;
      try { bytes = await readFile(file); } catch { throw new RequestError(404, 'Dashboard assets are missing. Run npm run build.'); }
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(bytes);
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 500;
      json(response, status, { error: status === 500 ? 'Could not complete the dashboard request.' : (error as Error).message });
      if (status === 500) console.error(error);
    }
  });

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/events' || request.headers.origin !== origin || request.headers.host !== `127.0.0.1:${port}`) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on('error', () => connection.terminate());
      connection.send(JSON.stringify({ type: 'changed', sequence: store.sequence() }));
    });
  });
  let cursor = store.sequence();
  const timer = setInterval(() => {
    const sequence = store.sequence();
    if (cursor !== sequence) {
      cursor = sequence;
      broadcast({ type: 'changed', sequence });
    }
  }, 250);
  server.listen(port, '127.0.0.1', () => console.log(`Dashboard: ${origin}`));
  process.once('SIGTERM', () => {
    clearInterval(timer);
    active?.abort.abort(new Error('Dashboard shutting down'));
    for (const client of sockets.clients) client.terminate();
    server.close(() => { if (!active) store.close(); });
  });
}

start().catch(error => { console.error(error); process.exitCode = 1; });
