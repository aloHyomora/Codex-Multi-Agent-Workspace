import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, open, readdir, readFile, realpath, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { contextSettings } from './context.ts';
import { executeRun } from './journal.ts';
import { readUsage } from './runtime.ts';
import { withRuntime } from './session.ts';
import { lockRunner, Store, type Run } from './store.ts';
import { executeWorkflow } from './workflow.ts';
import { roles, type Profile, type Role, type Workflow } from './workflow-types.ts';
import { executiveTeardownInstructions } from './report-template.ts';
import { savesPmReport, taskOptions } from './pm-report.ts';
import { gitHead } from './worktrees.ts';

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

const reportImageTypes: Record<string, string> = {
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
};

async function readSavedReport(cwd: string, name: string, reportPath: string, subdirectory = '') {
  try {
    const directory = join(await realpath(cwd), 'reports', subdirectory);
    const path = join(directory, name);
    if (reportPath !== path || await realpath(directory) !== directory) {
      throw new RequestError(404, 'Report not found.');
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile()) throw new RequestError(404, 'Report not found.');
      if (metadata.size > 16 * 1024 * 1024) throw new RequestError(413, 'Report is too large.');
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(404, 'Report not found.');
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

const repositoriesDirectory = join(homedir(), 'dev', 'github');

async function cloneRepository(input: string) {
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)\/?$/i.exec(input);
  const repository = match?.[2].replace(/\.git$/i, '');
  if (!repository || repository.startsWith('.') || !match) {
    throw new RequestError(400, 'Enter a GitHub HTTPS repository URL.');
  }
  const cwd = join(repositoriesDirectory, repository);
  await mkdir(repositoriesDirectory, { recursive: true });
  try {
    await mkdir(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RequestError(409, 'That folder already exists. Choose the local repository or move the existing folder.');
    }
    throw error;
  }

  try {
    await command('git', ['clone', '--no-recurse-submodules', '--template=', '--',
      `https://github.com/${match[1]}/${repository}.git`, cwd], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' },
      timeout: 120_000,
    });
  } catch {
    await rmdir(cwd).catch(() => {});
    throw new RequestError(502, 'Clone failed. Check the repository URL, network, and GitHub access.');
  }
  return gitRoot(cwd);
}

async function localRepositories() {
  const directory = repositoriesDirectory;
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw new RequestError(500, 'Could not load local repositories.');
  });
  const repositories = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const cwd = join(directory, entry.name);
    const marker = await stat(join(cwd, '.git')).catch(() => undefined);
    if (!marker?.isDirectory() && !marker?.isFile()) continue;
    const root = await gitRoot(cwd).catch(() => undefined);
    if (root && root === await realpath(cwd).catch(() => undefined)) {
      repositories.push({ name: entry.name, cwd: root });
    }
  }
  return repositories.sort((left, right) => left.name.localeCompare(right.name));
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

function developerInstructions(body: Payload) {
  const lines = field(body, 'developerFollowUps', 12000, '').split(/\r?\n/)
    .map(line => line.trim()).filter(Boolean);
  if (lines.length > 12) throw new RequestError(400, 'Use at most 12 developer follow-up lines.');
  return lines;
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
  let active: { id: string; kind: 'run' | 'workflow'; pause: boolean; abort: AbortController } | undefined;

  function broadcast(value: object) {
    const message = JSON.stringify(value);
    for (const socket of sockets.clients) {
      if (socket.bufferedAmount > 256_000) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }
  }

  function claim(id: string, kind: 'run' | 'workflow') {
    if (active) throw new RequestError(409, 'A task or workflow is already executing.');
    let unlock: () => void;
    try { unlock = lockRunner(directory); }
    catch { throw new RequestError(409, 'The workspace is already executing.'); }
    const job = { id, kind, pause: false, abort: new AbortController() };
    active = job;
    return { job, release: () => { active = undefined; unlock(); } };
  }

  function runtimeLog(runId: string) {
    return (value: object) => {
      const event = value as Payload;
      if (event.method === 'item/agentMessage/delta') {
        const params = event.params as Payload;
        if (typeof params.delta === 'string') {
          broadcast({ type: 'delta', runId, turnId: params.turnId, text: params.delta.slice(0, 4000) });
        }
        return;
      }
      const entry = displayEvent(event);
      if (entry) store.recordEvent(runId, entry.method, entry.data);
    };
  }

  function launch(run: Run) {
    project(run.cwd);
    const { job, release } = claim(run.id, 'run');
    store.setStatus(run.id, 'running');
    const log = runtimeLog(run.id);
    void withRuntime(run.cwd, true, runtime => executeRun(store, run, runtime, log, () => job.pause),
      log, run.model, job.abort.signal, taskOptions(run)).catch(error => {
      if (store.run(run.id).status !== 'needs_review') {
        store.setStatus(run.id, 'needs_review', String(error.message ?? error).slice(0, 300));
      }
    }).finally(release);
  }

  function launchWorkflow(workflow: Workflow) {
    project(workflow.cwd);
    const { job, release } = claim(workflow.id, 'workflow');
    void executeWorkflow(store, workflow, directory, async (run, options) => {
      const log = runtimeLog(run.id);
      await withRuntime(run.executionCwd ?? run.cwd, true,
        runtime => executeRun(store, run, runtime, log, () => job.pause),
        log, run.model, job.abort.signal, options);
    }, () => job.pause).catch(error => {
      workflow.status = 'needs_review';
      workflow.error = String(error.message ?? error).slice(0, 1000);
      store.saveWorkflow(workflow);
    }).finally(release);
  }

  function project(cwd: string) {
    if (!store.dashboard().projects.includes(cwd)) throw new RequestError(400, 'Register the project first.');
    return cwd;
  }

  function workflowDetail(workflow: Workflow) {
    return {
      ...workflow,
      runs: Object.fromEntries(Object.entries(workflow.stages).flatMap(([key, stage]) =>
        store.workflowRun(stage.runId) ? [[key, store.dashboardRun(stage.runId)]] : [])),
    };
  }

  function json(response: ServerResponse, status: number, data: unknown) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ws://127.0.0.1:${port}; img-src 'self' https:; frame-ancestors 'none'`);
    try {
      if (request.headers.host !== `127.0.0.1:${port}` || (request.headers.origin && request.headers.origin !== origin)) {
        throw new RequestError(403, 'Local dashboard origin required.');
      }
      const url = new URL(request.url ?? '/', origin);
      if (url.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
      const path = url.pathname;
      if (request.method === 'GET' && path === '/api/state') {
        return json(response, 200, { ...store.dashboard(), activeId: active?.kind === 'run' ? active.id : undefined, activeWorkflow: active?.kind === 'workflow' ? active.id : undefined,
          pausing: active?.pause, sequence: store.sequence(), workflows: store.workflows() });
      }
      if (request.method === 'GET' && path === '/api/projects/reports') {
        const cwd = project(url.searchParams.get('cwd') ?? '');
        const ids = store.projectBrief(cwd)?.reportLibrary ?? [];
        const reports = await Promise.all(ids.map(async id => {
          const run = store.workflowRun(id);
          if (!run || run.cwd !== cwd || run.role !== 'PM' || run.status !== 'completed') return null;
          const detail = store.dashboardRun(id);
          if (typeof detail.reportPath !== 'string') return null;
          const extension = extname(detail.reportPath);
          const fallback = run.prompts[0].split('\n')[0].slice(0, 120);
          const name = `pm-${id}${extension}`;
          const bytes = await readSavedReport(cwd, name, detail.reportPath).catch(() => null);
          const title = extension === '.md' ? bytes?.toString('utf8').match(/^# +(.+)$/m)?.[1]?.trim() : undefined;
          return { id, title: title || fallback, path: name };
        }));
        return json(response, 200, reports.filter(Boolean));
      }
      if (request.method === 'GET' && path === '/api/projects/brief') {
        const cwd = project(url.searchParams.get('cwd') ?? '');
        return json(response, 200, store.projectBrief(cwd) ?? { goal: '', instructions: '' });
      }
      if (request.method === 'GET' && path === '/api/projects/discover') {
        return json(response, 200, await localRepositories());
      }
      if (request.method === 'GET' && path === '/api/agents') {
        return json(response, 200, store.profiles(project(url.searchParams.get('cwd') ?? '')));
      }
      const workflowMatch = /^\/api\/workflows\/([\da-f-]{36})(?:\/(start|pause|approve|reject))?$/.exec(path);
      if (workflowMatch) {
        const [, id, action] = workflowMatch;
        let workflow = store.workflow(id);
        if (!workflow) throw new RequestError(404, 'Workflow not found.');
        if (request.method === 'GET' && !action) return json(response, 200, workflowDetail(workflow));
        if (request.method === 'POST' && action) {
          if (request.headers.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
          const body = await objectBody(request);
          workflow = store.workflow(id);
          if (!workflow) throw new RequestError(404, 'Workflow not found.');
          if (action === 'pause') {
            if (active?.kind !== 'workflow' || active.id !== id) throw new RequestError(409, 'Workflow is idle.');
            active.pause = true;
            broadcast({ type: 'changed', sequence: store.sequence() });
          } else if (action === 'approve' || action === 'reject') {
            if (workflow.status !== 'awaiting_approval') throw new RequestError(409, 'The plan is not awaiting approval.');
            if (action === 'approve' && body.developerFollowUps !== undefined) {
              workflow.developerFollowUps = developerInstructions(body);
            }
            workflow.approved = action === 'approve';
            workflow.status = workflow.approved ? 'ready' : 'rejected';
            store.saveWorkflow(workflow);
          } else {
            if (!['ready', 'paused', 'needs_review', 'running'].includes(workflow.status)) {
              throw new RequestError(409, 'This workflow cannot start in its current state.');
            }
            launchWorkflow(workflow);
          }
          return json(response, 202, { id });
        }
      }
      const reportImage = /^\/api\/runs\/([\da-f-]{36})\/report\/images\/([a-z0-9][a-z0-9_-]{0,99}\.(?:webp|png|jpe?g|gif))$/i.exec(path);
      if (request.method === 'GET' && reportImage) {
        const [, id, name] = reportImage;
        const run = store.workflowRun(id);
        if (!run || run.status !== 'completed') throw new RequestError(404, 'Report not found.');
        const { reportPath } = store.dashboardRun(id);
        if (typeof reportPath !== 'string' || !reportPath.endsWith('.md')) throw new RequestError(404, 'Report not found.');
        const root = await realpath(run.cwd);
        const file = await readSavedReport(run.cwd, name, join(root, 'reports', 'images', name), 'images');
        response.writeHead(200, { 'Content-Type': reportImageTypes[extname(name).toLowerCase()], 'Cache-Control': 'no-store' });
        return response.end(file);
      }
      const match = /^\/api\/runs\/([\da-f-]{36})(?:\/(pause|resume|approve|reject|report))?$/.exec(path);
      if (match) {
        const [, id, action] = match;
        let run: Run;
        try { run = store.run(id); } catch { throw new RequestError(404, 'Task not found.'); }
        if (request.method === 'GET' && !action) return json(response, 200, store.dashboardRun(id));
        if (request.method === 'GET' && action === 'report') {
          const detail = store.dashboardRun(id);
          const reportPath = typeof detail.reportPath === 'string' ? detail.reportPath : '';
          const extension = extname(reportPath ?? '');
          if (run.status !== 'completed' || !['.md', '.pptx'].includes(extension)) {
            throw new RequestError(404, 'Report not found.');
          }
          const name = `pm-${id}${extension}`;
          const file = await readSavedReport(run.cwd, name, reportPath);
          if (url.searchParams.get('download') === '1') {
            response.writeHead(200, {
              'Content-Type': extension === '.md' ? 'text/markdown; charset=utf-8'
                : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
              'Content-Disposition': `attachment; filename="${name}"`,
              'Cache-Control': 'no-store',
            });
            return response.end(file);
          }
          if (extension === '.md') return json(response, 200, { markdown: file.toString('utf8') });
          throw new RequestError(415, 'Use the download link for PowerPoint reports.');
        }
        if (request.method === 'POST' && action && action !== 'report') {
          if (request.headers.origin !== origin) throw new RequestError(403, 'Local dashboard origin required.');
          await objectBody(request);
          if (run.workflowId) throw new RequestError(409, 'Control this stage through its workflow.');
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
        if (path === '/api/projects/reports') {
          const cwd = project(field(body, 'cwd', 4096));
          const id = field(body, 'id', 36);
          const brief = store.projectBrief(cwd) ?? { goal: '', instructions: '' };
          const ids = brief.reportLibrary ?? [];
          if (body.remove === true) {
            store.saveProjectBrief(cwd, { ...brief, reportLibrary: ids.filter(saved => saved !== id) });
          } else {
            const run = store.workflowRun(id);
            if (!run || run.cwd !== cwd || run.status !== 'completed' || run.role !== 'PM' || !store.dashboardRun(id).reportPath) {
              throw new RequestError(404, 'Completed PM report not found.');
            }
            if (!ids.includes(id)) store.saveProjectBrief(cwd, { ...brief, reportLibrary: [...ids, id] });
          }
          return json(response, 200, { id });
        }
        if (path === '/api/projects/brief') {
          const cwd = project(field(body, 'cwd', 4096));
          const template = field(body, 'template', 30, '');
          if (!['', 'executive-teardown'].includes(template)) throw new RequestError(400, 'Invalid report template.');
          const previous = store.projectBrief(cwd);
          const reportTemplate = body.template === undefined ? previous?.reportTemplate : template === 'executive-teardown'
            ? { kind: 'executive-teardown' as const,
                instructions: field(body, 'reportInstructions', 8000, '') || executiveTeardownInstructions }
            : undefined;
          const brief = { ...previous, goal: field(body, 'goal', 12000, ''), instructions: field(body, 'instructions', 12000, ''), reportTemplate };
          store.saveProjectBrief(cwd, brief);
          return json(response, 200, brief);
        }
        if (path === '/api/projects/unregister') {
          const cwd = field(body, 'cwd', 4096);
          const activeCwd = active?.kind === 'run' ? store.run(active.id).cwd
            : active ? store.workflow(active.id)?.cwd : undefined;
          if (activeCwd === cwd) throw new RequestError(409, 'Pause the active project before unregistering it.');
          if (!store.unregister(cwd)) throw new RequestError(404, 'Project is not registered.');
          broadcast({ type: 'changed', sequence: store.sequence() });
          return json(response, 200, { cwd });
        }
        if (path === '/api/projects' || path === '/api/projects/clone') {
          const cwd = path.endsWith('/clone')
            ? await cloneRepository(field(body, 'url', 4096))
            : await gitRoot(field(body, 'cwd', 4096));
          store.register(cwd);
          broadcast({ type: 'changed', sequence: store.sequence() });
          return json(response, 201, { cwd });
        }
        if (path === '/api/agents' || path === '/api/agents/remove') {
          const cwd = project(field(body, 'cwd', 4096));
          const id = field(body, 'id', 64, '') || randomUUID();
          if (path.endsWith('/remove')) {
            if (!store.deleteProfile(cwd, id)) throw new RequestError(404, 'Agent not found.');
          } else {
            const role = field(body, 'role', 30) as Role;
            if (!roles.includes(role)) throw new RequestError(400, 'Invalid workflow role.');
            if (body.id && !store.profiles(cwd).some(profile => profile.id === id)) {
              throw new RequestError(404, 'Agent not found.');
            }
            const profile: Profile = { id, role, name: field(body, 'name', 60),
              prompt: field(body, 'prompt', 8000), model: field(body, 'model', 100, '') || undefined };
            store.saveProfile(cwd, profile);
          }
          broadcast({ type: 'changed', sequence: store.sequence() });
          return json(response, 200, { id });
        }
        if (path === '/api/workflows') {
          const cwd = project(field(body, 'cwd', 4096));
          const brief = store.projectBrief(cwd);
          const goal = field(body, 'goal', 20000, '') || brief?.goal;
          if (!goal) throw new RequestError(400, 'Set a project goal or enter a task request.');
          const developerFollowUps = developerInstructions(body);
          const maxRetries = Number(field(body, 'maxRetries', 4, '1'));
          if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
            throw new RequestError(400, 'Choose 0–3 QA retries.');
          }
          let settings;
          try { settings = contextSettings(field(body, 'threshold', 10, '40'), field(body, 'maxCompactions', 10, '5')); }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          const available = store.profiles(cwd);
          const profiles = {} as Record<Role, Profile>;
          for (const role of roles) {
            const id = field(body, role, 64);
            const profile = available.find(profile => profile.id === id && profile.role === role);
            if (!profile) throw new RequestError(400, `Choose a valid ${role} agent.`);
            profiles[role] = profile;
          }
          let base: string;
          try { base = await gitHead(cwd); } catch { throw new RequestError(400, 'The repository must have a base commit.'); }
          const workflow: Workflow = {
            id: randomUUID(), cwd, goal, brief, base, profiles, maxRetries, developerFollowUps, settings, status: 'ready',
            stages: {}, approved: false, attempt: 0,
          };
          store.saveWorkflow(workflow);
          return json(response, 201, { id: workflow.id });
        }
        if (path === '/api/runs') {
          const cwd = field(body, 'cwd', 4096);
          if (!store.dashboard().projects.includes(cwd)) throw new RequestError(400, 'Register the project first.');
          const brief = store.projectBrief(cwd);
          const goal = field(body, 'goal', 20_000, '') || brief?.goal;
          if (!goal) throw new RequestError(400, 'Set a project goal or enter a task request.');
          const followUp = field(body, 'followUp', 15_000, '');
          const agentName = field(body, 'agentName', 60, 'Codex') || 'Codex';
          const role = field(body, 'role', 30, 'Developer') || 'Developer';
          const model = field(body, 'model', 100, '') || undefined;
          let settings;
          try { settings = contextSettings(field(body, 'threshold', 10, '40'), field(body, 'maxCompactions', 10, '5')); }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          const reviewReport = role === 'PM' && body.reviewReport === true;
          const savePmReport = role === 'PM' && (!!brief?.reportTemplate || reviewReport || savesPmReport(cwd, role));
          const run = store.createRun(cwd, followUp ? [goal, followUp] : [goal], settings,
            { agentName, role, model }, body.approval === true, undefined, { brief, savePmReport, reviewReport });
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
