import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ContextSettings, Handoff } from './context.ts';
import type { ReportCheck, ReportTemplate } from './report-template.ts';
import type { Usage, WorkTurn } from './runtime.ts';
import { defaultPrompts, roles, type Profile, type Workflow } from './workflow-types.ts';

export type RunStatus = 'ready' | 'running' | 'paused' | 'completed' | 'needs_review' | 'awaiting_approval' | 'rejected';
export type AgentSettings = { agentName: string; role: string; model?: string };

export type ProjectBrief = { goal: string; instructions: string; reportTemplate?: ReportTemplate; reportLibrary?: string[] };
type RunProject = { brief?: ProjectBrief; savePmReport?: boolean; reviewReport?: boolean };

export type Run = RunProject & AgentSettings & {
  id: string;
  cwd: string;
  prompts: string[];
  settings: ContextSettings;
  status: RunStatus;
  executionCwd?: string;
  workflowId?: string;
};
export type Operation = {
  id: string;
  kind: 'start' | 'work' | 'compact';
  input: string;
  result: string | null;
  remoteId: string | null;
  usage: string | null;
};

function openDatabase(directory: string, name: string) {
  const path = join(directory, name);
  closeSync(openSync(path, 'a', 0o600));
  return new DatabaseSync(path);
}

export function lockRunner(directory: string) {
  const lock = openDatabase(directory, 'runner.sqlite');
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    this.db = openDatabase(directory, 'workspace.sqlite');
    try {
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      this.write(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 5) return;
        const addProjectBrief = () => this.db.exec(`
          ALTER TABLE projects ADD COLUMN brief TEXT;
          ALTER TABLE runs ADD COLUMN project_options TEXT;
          PRAGMA user_version=5;
        `);
        if (version === 4) { addProjectBrief(); return; }
        if (version === 3) {
          this.db.exec('ALTER TABLE projects ADD COLUMN registered INTEGER NOT NULL DEFAULT 1');
          addProjectBrief();
          return;
        }
        if (version !== 0 && version !== 1 && version !== 2) throw new Error(`Unsupported workspace schema version ${version}`);
        if (version === 0) this.db.exec(`
          CREATE TABLE projects (cwd TEXT PRIMARY KEY);
          CREATE TABLE decisions (id INTEGER PRIMARY KEY, cwd TEXT NOT NULL REFERENCES projects(cwd),
            body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
          CREATE TABLE runs (id TEXT PRIMARY KEY, cwd TEXT NOT NULL REFERENCES projects(cwd),
            prompts TEXT NOT NULL, settings TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
          CREATE TABLE operations (run_id TEXT NOT NULL REFERENCES runs(id), position INTEGER NOT NULL,
            id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, input TEXT NOT NULL, result TEXT,
            remote_id TEXT, usage TEXT, PRIMARY KEY (run_id, position));
          CREATE TABLE handoffs (run_id TEXT NOT NULL REFERENCES runs(id), previous_thread_id TEXT NOT NULL,
            stage INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, previous_thread_id));
          CREATE TABLE events (sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
            method TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        `);
        if (version !== 2) this.db.exec(`
          ALTER TABLE runs ADD COLUMN agent_name TEXT NOT NULL DEFAULT 'Codex';
          ALTER TABLE runs ADD COLUMN role TEXT NOT NULL DEFAULT 'Developer';
          ALTER TABLE runs ADD COLUMN model TEXT;
        `);
        this.db.exec(`
          ALTER TABLE runs ADD COLUMN execution_cwd TEXT;
          ALTER TABLE runs ADD COLUMN workflow_id TEXT;
          CREATE TABLE workflow_agents (cwd TEXT NOT NULL REFERENCES projects(cwd),
            id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(cwd,id));
          CREATE TABLE workflows (id TEXT PRIMARY KEY, cwd TEXT NOT NULL REFERENCES projects(cwd), data TEXT NOT NULL);
          CREATE TABLE workflow_events (sequence INTEGER PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id),
            status TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
          ALTER TABLE projects ADD COLUMN registered INTEGER NOT NULL DEFAULT 1;
        `);
        addProjectBrief();
        for (const row of this.db.prepare('SELECT cwd FROM projects').all()) this.seedProfiles(String(row.cwd));
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private write<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private event(runId: string, method: string, data: object) {
    this.db.prepare('INSERT INTO events(run_id,method,data) VALUES (?,?,?)')
      .run(runId, method, JSON.stringify(data));
  }

  createRun(cwd: string, prompts: string[], settings: ContextSettings,
    agent: AgentSettings = { agentName: 'Codex', role: 'Developer' }, approval = false,
    workflow?: { id: string; runId: string; executionCwd: string }, projectOptions?: RunProject): Run {
    const id = workflow?.runId ?? randomUUID();
    const status = approval ? 'awaiting_approval' : 'ready';
    this.write(() => {
      const created = this.db.prepare('INSERT OR IGNORE INTO projects (cwd) VALUES (?)').run(cwd);
      if (created.changes) this.seedProfiles(cwd);
      this.db.prepare(`INSERT INTO runs(id,cwd,prompts,settings,status,agent_name,role,model,workflow_id,execution_cwd,project_options)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, cwd, JSON.stringify(prompts), JSON.stringify(settings), status, agent.agentName, agent.role, agent.model ?? null,
          workflow?.id ?? null, workflow?.executionCwd ?? null, projectOptions ? JSON.stringify(projectOptions) : null);
      this.event(id, 'run/created', { status });
    });
    return { id, cwd, prompts, settings, status, workflowId: workflow?.id, executionCwd: workflow?.executionCwd, ...agent, ...projectOptions };
  }

  register(cwd: string) {
    this.write(() => {
      const created = this.db.prepare('INSERT OR IGNORE INTO projects (cwd) VALUES (?)').run(cwd);
      if (created.changes) this.seedProfiles(cwd);
      else this.db.prepare('UPDATE projects SET registered=1 WHERE cwd=? AND registered=0').run(cwd);
    });
  }

  unregister(cwd: string) {
    return this.db.prepare('UPDATE projects SET registered=0 WHERE cwd=? AND registered=1').run(cwd).changes > 0;
  }

  projectBrief(cwd: string): ProjectBrief | undefined {
    const brief = this.db.prepare('SELECT brief FROM projects WHERE cwd=? AND registered=1').get(cwd)?.brief;
    return typeof brief === 'string' ? JSON.parse(brief) : undefined;
  }

  saveProjectBrief(cwd: string, brief: ProjectBrief) {
    this.db.prepare('UPDATE projects SET brief=? WHERE cwd=? AND registered=1').run(JSON.stringify(brief), cwd);
  }

  private seedProfiles(cwd: string) {
    for (const role of roles) {
      const profile: Profile = { id: randomUUID(), name: role, role, prompt: defaultPrompts[role] };
      this.db.prepare('INSERT INTO workflow_agents VALUES (?,?,?)').run(cwd, profile.id, JSON.stringify(profile));
    }
  }

  profiles(cwd: string): Profile[] {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE cwd=?').get(cwd)) return [];
    return this.db.prepare('SELECT data FROM workflow_agents WHERE cwd=? ORDER BY rowid').all(cwd)
      .map(row => JSON.parse(String(row.data)));
  }

  saveProfile(cwd: string, profile: Profile) {
    this.db.prepare(`INSERT INTO workflow_agents VALUES (?,?,?)
      ON CONFLICT(cwd,id) DO UPDATE SET data=excluded.data`).run(cwd, profile.id, JSON.stringify(profile));
  }

  deleteProfile(cwd: string, id: string) {
    return !!this.db.prepare('DELETE FROM workflow_agents WHERE cwd=? AND id=?').run(cwd, id).changes;
  }

  workflow(id: string): Workflow | undefined {
    const row = this.db.prepare('SELECT data FROM workflows WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  }

  workflows(): Workflow[] {
    return this.db.prepare('SELECT data FROM workflows ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.data)));
  }

  saveWorkflow(workflow: Workflow) {
    this.write(() => {
      this.db.prepare(`INSERT INTO workflows VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(workflow.id, workflow.cwd, JSON.stringify(workflow));
      this.db.prepare('INSERT INTO workflow_events(workflow_id,status) VALUES (?,?)').run(workflow.id, workflow.status);
    });
  }

  workflowRun(id: string): Run | undefined {
    return this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(id) ? this.run(id) : undefined;
  }

  passedCommand(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM events WHERE run_id=? AND method='command/result'
      AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.exitCode')=0 LIMIT 1`).get(id);
  }

  firstResult(id: string): WorkTurn | undefined {
    const row = this.db.prepare(`SELECT result FROM operations WHERE run_id=? AND kind='work'
      AND result IS NOT NULL ORDER BY position LIMIT 1`).get(id);
    return row && JSON.parse(String(row.result));
  }

  resolveApproval(id: string, approve: boolean) {
    return this.write(() => {
      const status = approve ? 'ready' : 'rejected';
      const result = this.db.prepare("UPDATE runs SET status=? WHERE id=? AND status='awaiting_approval'").run(status, id);
      if (!result.changes) return false;
      this.event(id, 'run/approval', { status });
      return true;
    });
  }

  dashboard() {
    return {
      reviewReports: this.db.prepare(`SELECT run_id FROM events WHERE method='report/saved'
        AND json_extract(data,'$.reviewReady')=1`).all().map(row => String(row.run_id)),
      projects: this.db.prepare('SELECT cwd FROM projects WHERE registered=1 ORDER BY cwd').all().map(row => String(row.cwd)),
      runs: this.db.prepare('SELECT id FROM runs WHERE workflow_id IS NULL ORDER BY rowid DESC').all().map(row => this.run(String(row.id))),
    };
  }

  sequence() {
    return Number(this.db.prepare('SELECT (SELECT coalesce(max(sequence),0) FROM events) + (SELECT coalesce(max(sequence),0) FROM workflow_events) AS seq').get()?.seq ?? 0);
  }

  recordEvent(id: string, method: string, data: object) {
    if (['context/usage', 'context/compactionCompleted', 'context/rotationCompleted'].includes(method) &&
      'turnId' in data && typeof data.turnId === 'string') {
      this.db.prepare(`INSERT INTO events(run_id,method,data) SELECT ?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM events WHERE run_id=? AND method=? AND json_extract(data,'$.turnId')=?)`)
        .run(id, method, JSON.stringify(data), id, method, data.turnId);
      return;
    }
    this.event(id, method, data);
  }

  dashboardRun(id: string) {
    const run = this.run(id);
    return {
      ...run,
      reportPath: this.db.prepare(`SELECT json_extract(data,'$.path') AS path FROM events
        WHERE run_id=? AND method='report/saved' ORDER BY sequence DESC LIMIT 1`).get(id)?.path,
      operations: this.db.prepare(`SELECT position,kind,remote_id AS remoteId,result IS NOT NULL AS completed,
        CASE WHEN kind='work' THEN json_extract(result,'$.answer') END AS answer
        FROM operations WHERE run_id=? ORDER BY position`).all(id),
      handoffs: this.db.prepare(`SELECT previous_thread_id AS previousThreadId,stage,
        json_extract(data,'$.nextThreadId') AS nextThreadId FROM handoffs WHERE run_id=? ORDER BY rowid`).all(id),
      events: this.db.prepare(`SELECT * FROM (SELECT sequence,method,data,created_at AS at FROM events
        WHERE run_id=? ORDER BY sequence DESC LIMIT 120) ORDER BY sequence`).all(id)
        .map(row => ({ sequence: Number(row.sequence), method: String(row.method), at: String(row.at),
          data: JSON.parse(String(row.data)) })),
    };
  }

  run(id: string): Run {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    if (!row) throw new Error(`Unknown run: ${id}`);
    return {
      id, cwd: String(row.cwd), prompts: JSON.parse(String(row.prompts)),
      settings: JSON.parse(String(row.settings)), status: row.status as RunStatus, agentName: String(row.agent_name), role: String(row.role),
      ...(row.project_options ? JSON.parse(String(row.project_options)) as RunProject : {}),
      model: row.model === null ? undefined : String(row.model),
      executionCwd: row.execution_cwd === null ? undefined : String(row.execution_cwd),
      workflowId: row.workflow_id === null ? undefined : String(row.workflow_id),
    };
  }

  completeReport(id: string, path: string, checks: ReportCheck[], reviewReady: boolean) {
    this.write(() => {
      this.db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(id);
      this.event(id, 'report/saved', { path, checks, reviewReady });
      this.event(id, 'run/status', { status: 'completed' });
    });
  }

  setStatus(id: string, status: Run['status'], reason?: string) {
    this.write(() => {
      const update = this.db.prepare('UPDATE runs SET status=? WHERE id=? AND status<>?').run(status, id, status);
      if (update.changes || reason) this.event(id, 'run/status', { status, reason });
    });
  }

  addDecision(cwd: string, body: string) {
    return this.write(() => {
      const created = this.db.prepare('INSERT OR IGNORE INTO projects (cwd) VALUES (?)').run(cwd);
      if (created.changes) this.seedProfiles(cwd);
      return Number(this.db.prepare('INSERT INTO decisions(cwd,body) VALUES (?,?)').run(cwd, body).lastInsertRowid);
    });
  }

  report(runId?: string) {
    if (!runId) return {
      runs: this.db.prepare('SELECT id,cwd,status,created_at FROM runs ORDER BY rowid DESC').all(),
      decisions: this.db.prepare('SELECT * FROM decisions ORDER BY id').all(),
    };
    const { id, cwd, prompts, status, settings } = this.run(runId);
    return {
      id, cwd, requirements: prompts, status, settings,
      decisions: this.db.prepare('SELECT * FROM decisions WHERE cwd=? ORDER BY id').all(cwd),
      operations: this.db.prepare(`SELECT position,kind,remote_id,result IS NOT NULL AS completed
        FROM operations WHERE run_id=? ORDER BY position`).all(id),
      handoffs: this.db.prepare(`SELECT previous_thread_id,stage,
        json_extract(data, '$.nextThreadId') AS next_thread_id,
        json_extract(data, '$.resumedTurnId') AS resumed_turn_id
        FROM handoffs WHERE run_id=?`).all(id),
      events: this.db.prepare('SELECT sequence,method,data FROM events WHERE run_id=? ORDER BY sequence').all(id),
    };
  }

  operation(runId: string, position: number): Operation | undefined {
    return this.db.prepare(`SELECT id,kind,input,result,remote_id AS remoteId,usage
      FROM operations WHERE run_id=? AND position=?`).get(runId, position) as Operation | undefined;
  }

  begin(runId: string, position: number, kind: Operation['kind'], input: string) {
    const id = randomUUID();
    this.write(() => {
      this.db.prepare('INSERT INTO operations(run_id,position,id,kind,input) VALUES (?,?,?,?,?)')
        .run(runId, position, id, kind, input);
      this.event(runId, 'operation/prepared', { position, kind });
    });
    return id;
  }

  accept(runId: string, id: string, remoteId: string) {
    this.write(() => {
      const changed = this.db.prepare('UPDATE operations SET remote_id=? WHERE id=? AND remote_id IS NULL')
        .run(remoteId, id);
      if (changed.changes) this.event(runId, 'operation/accepted', { id, remoteId });
    });
  }

  observeUsage(id: string, usage: Usage | null) {
    this.db.prepare('UPDATE operations SET usage=? WHERE id=?').run(JSON.stringify(usage), id);
  }

  complete(runId: string, id: string, result: unknown) {
    this.write(() => {
      this.db.prepare('UPDATE operations SET result=? WHERE id=?').run(JSON.stringify(result), id);
      this.event(runId, 'operation/completed', { id });
    });
  }

  saveHandoff(runId: string, handoff: Handoff) {
    const stage = ['prepared', 'thread-created', 'resumed'].indexOf(handoff.state);
    return this.write(() => {
      const change = this.db.prepare(`INSERT INTO handoffs VALUES (?,?,?,?)
        ON CONFLICT(run_id,previous_thread_id) DO UPDATE SET stage=excluded.stage,data=excluded.data
        WHERE handoffs.stage < excluded.stage`)
        .run(runId, handoff.previousThreadId, stage, JSON.stringify(handoff));
      if (change.changes) this.event(runId, 'context/handoffSaved', {
        state: handoff.state, previousThreadId: handoff.previousThreadId, nextThreadId: handoff.nextThreadId,
      });
      return !!change.changes;
    });
  }
}
