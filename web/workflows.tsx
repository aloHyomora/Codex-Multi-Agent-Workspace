import { useEffect, useState, type FormEvent } from 'react';
import { defaultPrompts, roles, type Profile, type Role, type Workflow } from '../src/workflow-types.ts';
import type { Run } from '../src/store.ts';
import { api } from './api.ts';

type StageRun = Run & {
  operations: { position: number; kind: string; remoteId: string | null; answer: string | null }[];
  events: { sequence: number; method: string; data: Record<string, unknown> }[];
};
type Detail = Workflow & { runs: Record<string, StageRun> };
const statusLabel = (status: string) => status.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase());

export function WorkflowPane({ cwd, workflows, active, blocked, pausing, sequence, refresh, stream }: {
  cwd: string; workflows: Workflow[]; active?: string; blocked: boolean; pausing: boolean; sequence: number;
  refresh: () => Promise<void>; stream?: { runId: string; text: string };
}) {
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [editor, setEditor] = useState<Profile | 'new'>();
  const [newRole, setNewRole] = useState<Role>('Developer');
  const [create, setCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stageKey, setStageKey] = useState('');
  const current = workflows.find(workflow => workflow.id === selected);
  const inspected = current && detail?.id === current.id ? detail : undefined;
  const stage = inspected?.runs[stageKey];
  const pending = current?.status === 'awaiting_approval';
  const completeRoles = roles.every(role => profiles.some(profile => profile.role === role));

  async function loadProfiles() {
    if (cwd) setProfiles(await api<Profile[]>('/api/agents?cwd=' + encodeURIComponent(cwd)));
  }

  useEffect(() => { void loadProfiles().catch(error => setError(error.message)); }, [cwd]);
  useEffect(() => {
    if (!selected) return;
    let disposed = false;
    api<Detail>('/api/workflows/' + selected).then(result => { if (!disposed) setDetail(result); })
      .catch(error => { if (!disposed) setError(error.message); });
    return () => { disposed = true; };
  }, [selected, sequence]);

  async function request(use: () => Promise<void>) {
    setBusy(true); setError('');
    try { await use(); await refresh(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget).entries());
    void request(async () => {
      const result = await api<{ id: string }>('/api/workflows', { ...form, cwd });
      setSelected(result.id); setStageKey(''); setCreate(false);
    });
  }

  function saveAgent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget).entries());
    void request(async () => {
      await api('/api/agents', { ...form, cwd, id: editor === 'new' ? '' : editor?.id });
      setEditor(undefined); await loadProfiles();
    });
  }

  function action(command: string) {
    if (current) void request(async () => { await api('/api/workflows/' + current.id + '/' + command, {}); });
  }

  if (!cwd) return <div className="empty-detail">Register a local Git project to start a workflow.</div>;

  return <div className="workflow-layout">
    {error && <div className="error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
    <section className="inspector workflow-section" aria-label="Workflow runs">
      <header className="workflow-header"><h2>Runs</h2>
        <button className="primary" disabled={!completeRoles} onClick={() => { setCreate(!create); setError(''); }}>New workflow</button></header>
      {!completeRoles && <p>Add an agent for each of the four roles to start a workflow.</p>}
      {create && <form className="workflow-form" onSubmit={add}>
        <label>Goal<textarea name="goal" rows={3} maxLength={20000} autoFocus required /></label>
        <div className="fields">{roles.map(role => <label key={role}>{role}
          <select name={role} required>{profiles.filter(profile => profile.role === role).map(profile =>
            <option value={profile.id} key={profile.id}>{profile.name}</option>)}</select>
        </label>)}</div>
        <div className="fields">
          <label>Context threshold (%)<input name="threshold" type="number" min="0.01" max="100" step="any" defaultValue="40" required /></label>
          <label>Compaction limit<input name="maxCompactions" type="number" defaultValue="5" min="0" required /></label>
          <label>QA repair limit<input name="maxRetries" type="number" min="0" max="3" defaultValue="1" required /></label>
        </div>
        <label>Developer follow-ups (optional, one per line)
          <textarea name="developerFollowUps" rows={3} maxLength={12000} />
          <small>Each development task receives these instructions in order before QA.</small>
        </label>
        <button className="primary" disabled={busy}>Create workflow</button>
      </form>}
      {!workflows.length && <p>No workflows yet.</p>}
      {workflows.map(workflow => <button className={'card ' + (workflow.id === selected ? 'selected-card' : '')}
        key={workflow.id} aria-pressed={workflow.id === selected} onClick={() => {
          setSelected(workflow.id); setStageKey(''); setError('');
        }}>
        <span className={'badge ' + workflow.status}><i />{statusLabel(workflow.status)}</span><span className="card-title">{workflow.goal}</span>
      </button>)}
      {current && <div className="workflow-detail">
        <h3>{current.goal}</h3>
        <div className="workflow-actions">
          {pending && <>
            <button className="primary" disabled={busy} onClick={() => action('approve')}>Approve development</button>
            <button className="secondary" disabled={busy} onClick={() => action('reject')}>Reject plan</button>
          </>}
          {active === current.id && <button className="secondary" disabled={busy || pausing} onClick={() => action('pause')}>
            {pausing ? 'Pausing after turn…' : 'Pause after turn'}</button>}
          {active !== current.id && ['ready', 'running', 'paused', 'needs_review'].includes(current.status) &&
            <button className="primary" disabled={busy || blocked || !!active} onClick={() => action('start')}>
              {current.status === 'ready' ? current.approved ? 'Start development' : 'Start planning' : 'Resume workflow'}</button>}
        </div>
        {current.error && <div className="error" role="alert">{current.error}</div>}
        {current.tasks && <>
          <h3>Approved file scope {current.approved ? '' : '· proposed'}</h3>
          <div className="scope-list">{current.tasks.map(task => <div key={task.id}>
            <strong>{task.title}</strong><small>{task.dependsOn.length ? 'Depends on ' + task.dependsOn.join(', ') : 'No dependencies'}</small>
            {task.files.map(file => <code key={file}>{file}</code>)}
          </div>)}</div>
        </>}
        {!!current.developerFollowUps?.length && <>
          <h3>Developer follow-ups</h3>
          <ol>{current.developerFollowUps.map((instruction, index) => <li key={index}>{instruction}</li>)}</ol>
        </>}
        <h3>Stages</h3>
        <div className="workflow-stages">{Object.entries(current.stages).map(([key, entry]) => {
          const run = inspected?.runs[key];
          return <button key={key} className={'secondary ' + (stageKey === key ? 'stage-current' : '')}
            onClick={() => setStageKey(stageKey === key ? '' : key)}>{entry.role} · {key}
            <small>{statusLabel(run?.status ?? 'queued')}</small></button>;
        })}</div>
        {!Object.keys(current.stages).length && <p>No stages started.</p>}
        {stage && <div className="stage-detail" aria-label="Stage results">
          <h3>{stage.agentName} · {stage.role}</h3>
          <small>{String(stage.events.findLast(event => typeof event.data.model === 'string')?.data.model ?? stage.model ?? 'Codex default')}</small>
          {stage.operations.filter(operation => operation.kind === 'start').map(operation =>
            <code key={operation.position}>{operation.remoteId ?? 'Session pending'}</code>)}
          {stream?.runId === stage.id && stage.status === 'running' && <div className="output">{stream.text}</div>}
          {stage.operations.filter(operation => operation.answer).map(operation =>
            <div className="output" key={operation.position}>{operation.answer}</div>)}
          {stage.events.filter(event => ['context/usage', 'context/compactionCompleted', 'context/rotationCompleted', 'command/result'].includes(event.method))
            .map(event => <p key={event.sequence}>{stageEvent(event)}</p>)}
        </div>}
        {current.review && <div className="workflow-review"><h3>{current.review.passed ? 'Verified' : 'QA findings'}</h3>
          <p>{current.review.summary}</p><small>Repairs used {current.attempt} / {current.maxRetries}</small></div>}
        {current.artifact && <div className="workflow-review"><h3>Integration artifact</h3>
          <code>{current.artifact.branch}</code><code>{current.artifact.commit}</code><code>{current.artifact.cwd}</code></div>}
      </div>}
    </section>
    <section className="inspector workflow-section" aria-label="Agent settings">
      <header className="workflow-header"><h2>Agents</h2>
        <button className="secondary" onClick={() => { setNewRole('Developer'); setEditor('new'); setError(''); }}>Add agent</button></header>
      <div className="agent-list">{profiles.map(profile => <div key={profile.id}>
        <div><strong>{profile.name}</strong><small>{profile.role} · {profile.model || 'Codex default'}</small></div>
        <button className="secondary" aria-label={'Edit ' + profile.name} onClick={() => { setEditor(profile); setNewRole(profile.role); }}>Edit</button>
      </div>)}</div>
      {editor && <form className="workflow-form" key={editor === 'new' ? editor : editor.id} onSubmit={saveAgent}>
        <label>Name<input name="name" defaultValue={editor === 'new' ? '' : editor.name} maxLength={60} required /></label>
        <label>Role<select name="role" value={newRole} onChange={event => setNewRole(event.target.value as Role)}>
          {roles.map(role => <option key={role}>{role}</option>)}</select></label>
        <label>Model<input name="model" defaultValue={editor === 'new' ? '' : editor.model} maxLength={100} placeholder="Codex default" /></label>
        <label>Role instructions<textarea key={editor === 'new' ? newRole : editor.id} rows={5} name="prompt"
          defaultValue={editor === 'new' ? defaultPrompts[newRole] : editor.prompt} required maxLength={8000} /></label>
        <div className="workflow-actions">
          <button className="primary" disabled={busy}>Save agent</button>
          <button className="secondary" type="button" onClick={() => setEditor(undefined)}>Cancel</button>
          {editor !== 'new' && <button className="secondary" type="button" disabled={busy}
            onClick={() => request(async () => { await api('/api/agents/remove', { cwd, id: editor.id }); setEditor(undefined); await loadProfiles(); })}>Remove</button>}
        </div>
      </form>}
    </section>
  </div>;
}

function stageEvent(event: StageRun['events'][number]) {
  const { method, data } = event;
  if (method === 'command/result') return 'Shell check · ' + String(data.status) + (typeof data.exitCode === 'number' ? ' · exit ' + data.exitCode : '');
  if (method === 'context/rotationCompleted') return 'Session handed off';
  if (method === 'context/compactionCompleted') return 'Compacted · ' + data.compactions;
  const usage = data.usage as { percent: number } | null;
  return usage ? `Context · ${usage.percent.toFixed(1)}%` : 'No usage reported';
}
