import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Run } from '../src/store.ts';
import type { Workflow } from '../src/workflow-types.ts';
import { api } from './api.ts';
import { WorkflowPane } from './workflows.tsx';
import './style.css';

type Event = { sequence: number; method: string; at: string; data: Record<string, unknown> };
type Detail = Run & {
  operations: { position: number; kind: string; remoteId: string | null; completed: number; answer: string | null }[];
  handoffs: { previousThreadId: string; nextThreadId: string | null; stage: number }[];
  events: Event[];
};
type State = { projects: string[]; runs: Run[]; workflows: Workflow[]; activeId?: string; activeWorkflow?: string; pausing?: boolean; sequence: number };
type Stream = { type: 'delta'; runId: string; turnId: string; text: string };
const initial: State = { projects: [], runs: [], workflows: [], sequence: 0 };

const statuses: Record<Run['status'], string> = {
  ready: 'Ready', running: 'Running', completed: 'Completed', paused: 'Paused',
  awaiting_approval: 'Needs approval', rejected: 'Rejected', needs_review: 'Needs review',
};
const eventLabels: Record<string, string> = {
  'run/created': 'Task created', 'run/status': 'Task status', 'run/approval': 'Approval decision',
  'run/pauseRequested': 'Pause requested', 'thread/start': 'Session opened', 'thread/resume': 'Session resumed',
  'turn/started': 'Turn started', 'turn/completed': 'Turn finished', 'context/usage': 'Context measured',
  'context/compactionCompleted': 'Context compacted', 'context/rotationCompleted': 'Session handed off',
  'context/handoffSaved': 'Handoff saved', 'command/result': 'Shell check finished',
};
const title = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const shortId = (id: string) => id.slice(-8);
const number = (value: number) => new Intl.NumberFormat('en').format(value);

function Badge({ status }: { status: Run['status'] }) {
  return <span className={'badge ' + status}><i />{statuses[status]}</span>;
}

function App() {
  const [state, setState] = useState(initial);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [modal, setModal] = useState<'project' | 'task'>();
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<Stream>();
  const [tab, setTab] = useState<'activity' | 'sessions'>('activity');
  const [view, setView] = useState<'board' | 'activity' | 'workflows'>('board');
  const revision = useRef(0);

  async function refresh() {
    const current = ++revision.current;
    const data = await api<State>('/api/state');
    if (current === revision.current) setState(data);
  }
  useEffect(() => {
    let disposed = false;
    let connection: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    const sync = () => void refresh().catch(error => { if (!disposed) setError(error.message); });
    const open = () => {
      connection = new WebSocket('ws://' + window.location.host + '/events');
      connection.onopen = () => { setConnected(true); sync(); };
      connection.onmessage = ({ data }) => {
        const event = JSON.parse(String(data));
        if (event.type === 'changed') sync();
        if (event.type === 'delta') {
          setStream(previous => previous && previous.turnId === event.turnId
            ? { ...event, text: (previous.text + event.text).slice(-10000) } : event);
        }
      };
      connection.onclose = () => {
        if (!disposed) { setConnected(false); retry = setTimeout(open, 1200); }
      };
    };
    sync();
    open();
    return () => { disposed = true; clearTimeout(retry); connection.close(); };
  }, []);

  useEffect(() => {
    if (!selected) { setDetail(undefined); return; }
    let cancelled = false;
    api<Detail>('/api/runs/' + selected).then(value => { if (!cancelled) setDetail(value); })
      .catch(error => { if (!cancelled) setError(error.message); });
    return () => { cancelled = true; };
  }, [selected, state.sequence]);

  const activeProject = state.projects.includes(project) ? project : state.projects[0] ?? '';
  const runs = state.runs.filter(run => run.cwd === activeProject);
  const completed = runs.filter(run => run.status === 'completed').length;
  const active = runs.filter(run => run.id === state.activeId).length;
  const unreviewed = runs.filter(run => ['awaiting_approval', 'needs_review'].includes(run.status)).length;
  const selectedRun = runs.find(run => run.id === selected);
  const inspected = selectedRun && detail?.id === selectedRun.id ? detail : undefined;
  const progress = runs.length ? Math.round(completed * 100 / runs.length) : 0;
  const latestUsage = inspected?.events.findLast(event => event.method === 'context/usage' || event.method === 'thread/tokenUsage/updated')?.data.usage as
    { tokens: number; window: number; percent: number } | null | undefined;
  const compactions = inspected?.events.findLast(event => typeof event.data.compactions === 'number')?.data.compactions as number | undefined;
  const runtimeModel = inspected?.events.findLast(event => typeof event.data.model === 'string')?.data.model as string | undefined;
  const activity = inspected?.events.filter(event => eventLabels[event.method]) ?? [];

  function closeDialog() {
    setModal(undefined);
    setError('');
  }

  function selectProject(cwd: string) {
    setProject(cwd); setSelected(''); setDetail(undefined); setView('board'); setError('');
  }
  async function action(id: string, command: string) {
    setBusy(true); setError('');
    try { await api('/api/runs/' + id + '/' + command, {}); await refresh(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const form = new FormData(event.currentTarget);
    try {
      if (modal === 'project') {
        const result = await api<{cwd: string}>('/api/projects', { cwd: form.get('cwd') });
        selectProject(result.cwd);
      } else {
        const result = await api<{id: string}>('/api/runs', { ...Object.fromEntries(form.entries()),
          cwd: activeProject, approval: form.has('approval') });
        setSelected(result.id);
        setTab('activity');
      }
      setModal(undefined);
      await refresh();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  const columns: { label: string; tone: string; check: (run: Run) => boolean }[] = [
    { label: 'Queue', tone: 'queue', check: run => ['awaiting_approval', 'ready'].includes(run.status) },
    { label: 'In progress', tone: 'in-progress', check: run => ['running', 'paused', 'needs_review'].includes(run.status) },
    { label: 'Closed', tone: 'closed', check: run => ['completed', 'rejected'].includes(run.status) },
  ];
  const labels = [
    ['Tasks', String(runs.length), 'tasks'],
    ['Active runs', String(active), 'active'],
    ['Needs attention', String(unreviewed), 'attention'],
    ['Completion', progress + '%', 'completion'],
  ];

  return <div className="shell">
    <aside className="rail">
      <div className="brand"><div className="brand-mark" aria-hidden="true">›_</div><div><strong>Codex</strong><small>WORKSPACE</small></div></div>
      <div className="rail-section">
        <span className="rail-label">WORKSPACE</span>
        <button className={'nav ' + (view === 'board' ? 'current' : '')} onClick={() => setView('board')}><span aria-hidden="true">▦</span> Task board</button>
        <button className={'nav ' + (view === 'activity' ? 'current' : '')} onClick={() => {
          setView('activity');
          if (!selectedRun && runs[0]) setSelected(runs[0].id);
        }}><span aria-hidden="true">≋</span> Run activity</button>
        <button className={'nav ' + (view === 'workflows' ? 'current' : '')} onClick={() => setView('workflows')}><span aria-hidden="true">⇄</span> Workflows</button>
      </div>
      <div className="rail-section">
        <div className="rail-projects"><span className="rail-label">PROJECTS</span><button aria-label="Register project" className="rail-add" onClick={() => { setError(''); setModal('project'); }}>+</button></div>
        {state.projects.map(path => <button key={path} title={path} onClick={() => selectProject(path)}
          className={'nav project ' + (activeProject === path ? 'selected-project' : '')}><i />{title(path)}</button>)}
        {!state.projects.length && <button className="nav" onClick={() => { setError(''); setModal('project'); }}>+ Register a project</button>}
      </div>
      <div className="rail-footer"><i /> Local workspace</div>
    </aside>
    <main>
      <header className="top"><div>Workspace <span>/</span> <strong>{activeProject ? title(activeProject) : 'Projects'}</strong></div>
        <span className={'connection ' + (connected ? 'online' : '')}><i />{connected ? 'Live' : 'Reconnecting'}</span>
      </header>
      <div className="content">
        <div className="heading">
          <div><div className="kicker">{activeProject ? 'PROJECT OVERVIEW' : 'WORKSPACE OVERVIEW'}</div>
            <h1>{view === 'board' ? 'Task board' : view === 'activity' ? 'Run activity' : 'Workflows'}</h1>
          </div>
          {(view !== 'workflows' || !activeProject) && <button className="primary" onClick={() => { setError(''); setModal(activeProject ? 'task' : 'project'); }}>
            <b aria-hidden="true">+</b> {activeProject ? 'New task' : 'Register project'}
          </button>}
        </div>
        {error && !modal && <div className="error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
        {view === 'workflows' ? <WorkflowPane key={activeProject} cwd={activeProject}
          workflows={state.workflows.filter(workflow => workflow.cwd === activeProject)} active={state.activeWorkflow}
          blocked={!!state.activeId} pausing={!!state.pausing} sequence={state.sequence} refresh={refresh} stream={stream} /> : <>
        {view === 'board' && <>
          <section aria-label="Project metrics" className="metrics">
            {labels.map(([label, value, tone]) => <article key={tone} className={'metric ' + tone}>
              <span>{label}</span><strong>{value}</strong>
              {tone === 'completion' && <progress aria-label="Completion" max={100} value={progress} />}
            </article>)}
          </section>
          <section aria-label="Kanban board" className="board">
            {columns.map(column => {
              const cards = runs.filter(column.check);
              return <section className={'column ' + column.tone} key={column.label}>
                <header><i /><h2>{column.label}</h2><span>{cards.length}</span></header>
                {cards.length ? cards.map(run => <button className={'card ' + (selectedRun?.id === run.id ? 'selected-card' : '')}
                  key={run.id} onClick={() => { setSelected(run.id); setTab('activity'); }} aria-pressed={selectedRun?.id === run.id}>
                  <Badge status={run.id === state.activeId ? 'running' : run.status} />
                  <span className="card-title">{run.prompts[0]}</span>
                  <span className="card-agent"><i />{run.agentName}<span>·</span>{run.role}</span>
                </button>) : <div className="empty-column">No tasks</div>}
              </section>;
            })}
          </section>
        </>}
        {view === 'activity' && !!runs.length && <label className="choose">Task
          <select value={selectedRun?.id || ''} onChange={event => setSelected(event.target.value)}>
            <option value="">Select a task</option>
            {runs.map(run => <option value={run.id} key={run.id}>{run.prompts[0].slice(0, 100)}</option>)}
          </select>
        </label>}
        <section className="inspector" aria-label="Task details">
          <div className="inspect-head">
            <div><div className="kicker">RUN INSPECTOR</div><h2>{selectedRun ? selectedRun.prompts[0] : 'Task details'}</h2></div>
            {selectedRun && <Badge status={selectedRun.status} />}
          </div>
          {!selectedRun ? <div className="empty-detail">{activeProject ? 'Select a task to inspect its session, activity, and results.' : 'Register a local Git repository to create a task.'}</div> : <>
            <div className="inspect-actions">
              {selectedRun.status === 'awaiting_approval' && <>
                <button className="primary" disabled={busy} onClick={() => action(selectedRun.id, 'approve')}>Approve</button>
                <button className="secondary" disabled={busy} onClick={() => action(selectedRun.id, 'reject')}>Reject</button>
              </>}
              {selectedRun.id === state.activeId &&
                <button className="secondary" disabled={busy || state.pausing} onClick={() => action(selectedRun.id, 'pause')}>
                  {state.pausing ? 'Pausing after turn…' : 'Pause after turn'}
                </button>}
              {selectedRun.id !== state.activeId && ['ready', 'paused', 'needs_review', 'running'].includes(selectedRun.status) &&
                <button className="primary" disabled={busy || !!state.activeId} onClick={() => action(selectedRun.id, 'resume')}>
                  {selectedRun.status === 'ready' ? 'Run task' : 'Resume'}
                </button>}
            </div>
            <div className="run-data">
              <div><span>Agent</span><strong>{selectedRun.agentName}</strong><small>{selectedRun.role}</small></div>
              <div><span>Model</span><strong>{runtimeModel ?? selectedRun.model ?? 'Default'}</strong><small>Codex App Server</small></div>
              <div><span>Context</span><strong>{latestUsage ? latestUsage.percent.toFixed(1) + '%' : '—'}</strong>
                <small>{latestUsage ? number(latestUsage.tokens) + ' / ' + number(latestUsage.window) : 'No usage reported'}</small></div>
              <div><span>Compactions</span><strong>{compactions ?? 0} / {selectedRun.settings.maxCompactions}</strong>
                <small>{selectedRun.settings.threshold}% threshold</small></div>
            </div>
            <div className="tabs">
              <button className={tab === 'activity' ? 'active-tab' : ''} onClick={() => setTab('activity')}>Activity</button>
              <button className={tab === 'sessions' ? 'active-tab' : ''} onClick={() => setTab('sessions')}>Sessions & results</button>
            </div>
            {tab === 'activity' ? <div className="inspect-body">
              {state.activeId === selectedRun.id && stream?.runId === selectedRun.id &&
                <div className="output" aria-label="Live model response">{stream.text}</div>}
              <div className="timeline">
                {[...activity].reverse().map(event => <div key={event.sequence}><time>{new Date(event.at.replace(' ', 'T') + 'Z').toLocaleTimeString([], { hour12: false })}</time>
                  <i /><strong>{eventLabels[event.method]}</strong><span>{activityText(event)}</span></div>)}
                {!activity.length && <p>No execution events yet.</p>}
              </div>
            </div> : <div className="inspect-body">
              <div className="results">
                <h3>Sessions</h3>
                {inspected?.operations.filter(operation => operation.kind === 'start').map(operation => <code key={operation.position}>{operation.remoteId ?? 'Pending'}</code>)}
                {!inspected?.operations.some(operation => operation.kind === 'start') && <p>No sessions yet.</p>}
                {inspected?.handoffs.map(handoff => <p key={handoff.previousThreadId}>{handoff.stage === 2 ? 'Resumed' : 'Pending'}
                  {' · '}{shortId(handoff.previousThreadId)} → {handoff.nextThreadId ? shortId(handoff.nextThreadId) : 'pending'}</p>)}
                <h3>Results</h3>
                {inspected?.operations.filter(operation => operation.answer).map(operation =>
                  <div className="output" key={operation.position}>{operation.answer}</div>)}
                {activity.filter(event => event.method === 'command/result').map(event => <p key={event.sequence}>{activityText(event)}</p>)}
                {!inspected?.operations.some(operation => operation.answer) && <p>No model results yet.</p>}
              </div>
            </div>}
          </>}
        </section>
        </>}
      </div>
    </main>
    {modal && <div className="backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) closeDialog(); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <header><h2 id="dialog-title">{modal === 'project' ? 'Register project' : 'New task'}</h2>
          <button className="close" aria-label="Close dialog" disabled={busy} onClick={closeDialog}>×</button></header>
        <form onSubmit={submit}>
          {modal === 'project' ? <label>Local Git repository path<input name="cwd" placeholder="/path/to/repository" required autoFocus /></label> : <>
            <label>Goal<textarea name="goal" rows={3} maxLength={20000} required autoFocus /></label>
            <label>Follow-up <small>Optional</small><textarea name="followUp" rows={2} maxLength={15000} /></label>
            <div className="fields"><label>Agent name<input name="agentName" defaultValue="Codex" maxLength={60} /></label>
              <label>Role<select name="role" defaultValue="Developer">{['Developer', 'Planner', 'PM', 'QA'].map(role => <option key={role}>{role}</option>)}</select></label></div>
            <label>Model<input name="model" placeholder="Codex default" maxLength={100} /></label>
            <div className="fields"><label>Context threshold (%)<input name="threshold" type="number" min="0.01" max="100" step="any" defaultValue="40" required /></label>
              <label>Compaction limit<input name="maxCompactions" type="number" min="0" step="1" defaultValue="5" required /></label></div>
            <label className="checkbox"><input name="approval" type="checkbox" /> Require approval before execution</label>
          </>}
          {error && <div className="error" role="alert">{error}</div>}
          <footer><button className="secondary" type="button" disabled={busy} onClick={closeDialog}>Cancel</button>
            <button className="primary" disabled={busy}>{busy ? 'Saving…' : modal === 'project' ? 'Register' : 'Create task'}</button></footer>
        </form>
      </section>
    </div>}
  </div>;
}

function activityText(event: Event) {
  const data = event.data;
  if (data.reason) return String(data.reason);
  if (event.method === 'command/result') return 'Shell check · ' + String(data.status) +
    (typeof data.exitCode === 'number' ? ' · exit ' + data.exitCode : '');
  if (typeof data.status === 'string') return statuses[data.status as Run['status']] ?? data.status;
  if (typeof data.state === 'string') return data.state.replaceAll('-', ' ');
  if (typeof data.compactions === 'number' && event.method === 'context/compactionCompleted') return String(data.compactions);
  if (typeof data.threadId === 'string') return 'Session ' + shortId(data.threadId);
  return '';
}

createRoot(document.getElementById('root')!).render(<App />);
