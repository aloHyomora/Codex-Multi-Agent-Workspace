import { executiveTeardownInstructions, type ReportCheck } from '../src/report-template.ts';
import { MarkdownResult, ReportLibrary, SavedReport, reportSummary } from './report-view.js';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { taskRoles } from '../src/task-roles.ts';
import type { ProjectBrief, Run } from '../src/store.ts';
import type { Workflow } from '../src/workflow-types.ts';
import { api } from './api.ts';
import { WorkflowPane } from './workflows.tsx';
import { LanguageContext, languageKey, statusLabel, useTranslation, type Language, type Translate } from './i18n.ts';
import './style.css';

type Event = { sequence: number; method: string; at: string; data: Record<string, unknown> };
type Detail = Run & {
  reportPath?: string;
  operations: { position: number; kind: string; remoteId: string | null; completed: number; answer: string | null }[];
  handoffs: { previousThreadId: string; nextThreadId: string | null; stage: number }[];
  events: Event[];
};
type State = { projects: string[]; runs: Run[]; workflows: Workflow[]; reviewReports?: string[]; activeId?: string; activeWorkflow?: string; pausing?: boolean; sequence: number };
type Repository = { name: string; cwd: string };
type Stream = { type: 'delta'; runId: string; turnId: string; text: string };
const initial: State = { projects: [], runs: [], workflows: [], sequence: 0 };

const eventLabels: Record<string, string> = {
  'report/saved': 'Report saved',
  'run/created': 'Task created', 'run/status': 'Task status', 'run/approval': 'Approval decision',
  'run/pauseRequested': 'Pause requested', 'thread/start': 'Session opened', 'thread/resume': 'Session resumed',
  'turn/started': 'Turn started', 'turn/completed': 'Turn finished', 'context/usage': 'Context measured',
  'context/compactionCompleted': 'Context compacted', 'context/rotationCompleted': 'Session handed off',
  'context/handoffSaved': 'Handoff saved', 'command/result': 'Shell check finished',
};
const taskExamples: Record<(typeof taskRoles)[number], string> = {
  Developer: 'Inspect [component] and propose the smallest implementation plan for [goal]. List affected files and verification steps.',
  Planner: 'Analyze [game] from first launch to the first area unlock using [gameplay link]. Map the core loop, gates, and risks to verify.',
  PM: 'Plan the teardown of [game] using [source links]. Select a shared playthrough, assign roles, and outline the report.',
  QA: 'Check [finding] against [evidence]. List what can be reproduced, gaps, and the next verification steps.',
  Designer: 'Find reusable assets for [scene]. Compare fit, license, attribution, and integration effort before proposing custom work.',
  'Visual & Spatial Designer': 'Review [gameplay link] for [game]. Compare silhouettes, 3D modeling, color, navigation cues, and HUD readability. Cite timestamps.',
  'Game Presentation Designer': 'Review one ordinary and one rare catch in [gameplay link]. Track input, camera, effects, sound, and return of control with timestamps.',
  'Monetization & Balance Designer': 'Trace early income, upgrades, and paid offers in [game] using [sources]. Compare free and paid progression at the same milestone.',
};

const title = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const shortId = (id: string) => id.slice(-8);
const number = (value: number) => new Intl.NumberFormat('en').format(value);

function Badge({ status }: { status: Run['status'] }) {
  const t = useTranslation();
  return <span className={'badge ' + status}><i />{statusLabel(t, status)}</span>;
}

function ReportChecks({ checks, requestedReview, t }: {
  checks: ReportCheck[]; requestedReview: boolean; t: Translate;
}) {
  if (!checks.length) return null;
  return <section className="report-checks" aria-label={t('Report format checks')}>
    <h4>{t('Report format checks')}</h4>
    <ul>{checks.map(check => <li key={check.label}>
      {t(check.label)} · {t(check.passed ? 'Passed' : 'Needs correction')}
      {!!check.details?.length && <ul>{check.details.map((detail, index) => <li key={index}>{detail}</li>)}</ul>}
    </li>)}</ul>
    {requestedReview && checks.some(check => !check.passed) && <p>{t('Correct the format before final review.')}</p>}
  </section>;
}

function ProjectBriefForm({ cwd }: { cwd: string }) {
  const t = useTranslation();
  const [brief, setBrief] = useState<ProjectBrief>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    api<ProjectBrief>('/api/projects/brief?cwd=' + encodeURIComponent(cwd))
      .then(value => { if (!cancelled) setBrief(value); })
      .catch(error => { if (!cancelled) setError(error.message); });
    return () => { cancelled = true; };
  }, [cwd]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setSaved(false); setError('');
    try {
      setBrief(await api<ProjectBrief>('/api/projects/brief', { cwd, ...brief,
        template: brief?.reportTemplate?.kind ?? '', reportInstructions: brief?.reportTemplate?.instructions ?? '' }));
      setSaved(true);
    } catch (error) { setError((error as Error).message); }
    finally { setSaving(false); }
  }

  return <section className="inspector project-brief" aria-label={t('Project brief')}>
    <h2>{t('Project brief')}</h2>
    {brief && <form onSubmit={save}>
      <label>{t('Project goal')}<textarea value={brief.goal} rows={2} maxLength={12000} disabled={saving}
        onChange={event => { setBrief({ ...brief, goal: event.target.value }); setSaved(false); }} /></label>
      <label>{t('Shared instructions')}<textarea value={brief.instructions} rows={3} maxLength={12000} disabled={saving}
        onChange={event => { setBrief({ ...brief, instructions: event.target.value }); setSaved(false); }} /></label>
      <details className="report-template" open={brief.reportTemplate ? true : undefined}>
        <summary>{t('Report template')}</summary>
        <label>{t('PM report format')}
          <select value={brief.reportTemplate?.kind ?? ''} disabled={saving} onChange={event => {
            setBrief({ ...brief, reportTemplate: event.target.value
              ? { kind: 'executive-teardown', instructions: executiveTeardownInstructions } : undefined });
            setSaved(false);
          }}>
            <option value="">{t('No template')}</option>
            <option value="executive-teardown">{t('Executive teardown report')}</option>
          </select>
        </label>
        {brief.reportTemplate && <label>{t('Report instructions')}
          <textarea rows={5} maxLength={8000} disabled={saving} value={brief.reportTemplate.instructions}
            onChange={event => {
              setBrief({ ...brief, reportTemplate: { kind: 'executive-teardown', instructions: event.target.value } });
              setSaved(false);
            }} />
        </label>}
      </details>
      <div className="workflow-actions">
        <button className="primary" disabled={saving}>{t(saving ? 'Saving…' : 'Save project brief')}</button>
        {saved && <span role="status">{t('Project brief saved')}</span>}
      </div>
    </form>}
    {error && <p role="alert">{t(error)}</p>}
  </section>;
}

function Dashboard() {
  const [language, setLanguage] = useState<Language>(() => {
    try { return localStorage.getItem(languageKey) === 'en' ? 'en' : 'ko'; }
    catch { return 'ko'; }
  });
  useEffect(() => {
    document.documentElement.lang = language;
    try { localStorage.setItem(languageKey, language); } catch { /* preference is still available for this page */ }
  }, [language]);
  return <LanguageContext.Provider value={language}><App language={language} setLanguage={setLanguage} /></LanguageContext.Provider>;
}

function App({ language, setLanguage }: { language: Language; setLanguage: (language: Language) => void }) {
  const t = useTranslation();
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try { return localStorage.getItem('workspace-sidebar') !== 'closed'; }
    catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem('workspace-sidebar', sidebarOpen ? 'open' : 'closed'); }
    catch { /* preference is still available for this page */ }
  }, [sidebarOpen]);
  const sidebarLabel = t(sidebarOpen ? 'Close sidebar' : 'Open sidebar');
  const [state, setState] = useState(initial);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [projectMenu, setProjectMenu] = useState('');
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [modal, setModal] = useState<'project' | 'task'>();
  const [repositories, setRepositories] = useState<Repository[]>();
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [repositoryPath, setRepositoryPath] = useState('');
  const [taskRole, setTaskRole] = useState<(typeof taskRoles)[number]>('Developer');
  const [taskGoal, setTaskGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<Stream>();
  const [tab, setTab] = useState<'activity' | 'sessions'>('activity');
  const [view, setView] = useState<'board' | 'activity' | 'workflows' | 'reports'>('board');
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

  useEffect(() => {
    if (modal !== 'project') return;
    let cancelled = false;
    setRepositoryPath('');
    setRepositories(undefined);
    setDiscoveryFailed(false);
    api<Repository[]>('/api/projects/discover')
      .then(result => { if (!cancelled) setRepositories(result); })
      .catch(() => { if (!cancelled) setDiscoveryFailed(true); });
    return () => { cancelled = true; };
  }, [modal]);

  const activeProject = state.projects.includes(project) ? project : state.projects[0] ?? '';
  const runs = state.runs.filter(run => run.cwd === activeProject);
  const publishedReports = new Set(state.reviewReports);
  const reviewReportId = (runs.find(run => publishedReports.has(run.id)) ??
    runs.find(run => run.status === 'completed' && run.savePmReport && run.reviewReport === undefined))?.id;
  const completed = runs.filter(run => run.status === 'completed').length;
  const active = runs.filter(run => run.id === state.activeId).length;
  const unreviewed = runs.filter(run => ['awaiting_approval', 'needs_review'].includes(run.status)).length;
  const selectedRun = runs.find(run => run.id === selected);
  const inspected = selectedRun && detail?.id === selectedRun.id ? detail : undefined;
  const reportChecks = inspected?.events.find(event => event.method === 'report/saved')?.data.checks;
  const progress = runs.length ? Math.round(completed * 100 / runs.length) : 0;
  const latestUsage = inspected?.events.findLast(event => event.method === 'context/usage' || event.method === 'thread/tokenUsage/updated')?.data.usage as
    { tokens: number; window: number; percent: number } | null | undefined;
  const compactions = inspected?.events.findLast(event => typeof event.data.compactions === 'number')?.data.compactions as number | undefined;
  const runtimeModel = inspected?.events.findLast(event => typeof event.data.model === 'string')?.data.model as string | undefined;
  const activity = inspected?.events.filter(event => eventLabels[event.method]) ?? [];

  const hasResearchFindings = runs.some(run => run.status === 'completed' &&
    ['Planner', 'Visual & Spatial Designer', 'Game Presentation Designer', 'Monetization & Balance Designer'].includes(run.role));
  const taskExample = t(taskRole === 'PM' && hasResearchFindings
    ? 'Consolidate the findings pasted below into a decision-ready report. Default to Markdown or PowerPoint for a briefing. Cite evidence and flag gaps.\n\n[Paste completed role findings here]'
    : taskExamples[taskRole]);

  function openTaskDialog() {
    setTaskRole('Developer');
    setTaskGoal('');
    setModal('task');
  }

  function closeDialog() {
    setModal(undefined);
    setError('');
  }

  function selectProject(cwd: string) {
    setProject(cwd); setSelected(''); setDetail(undefined); setView('board'); setError('');
  }
  async function unregisterProject(cwd: string) {
    setProjectMenu('');
    setError('');
    try {
      await api('/api/projects/unregister', { cwd });
      if (cwd === activeProject) selectProject('');
      await refresh();
    } catch (error) { setError((error as Error).message); }
  }

  async function action(id: string, command: string) {
    setBusy(true); setError('');
    try { await api('/api/runs/' + id + '/' + command, {}); await refresh(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  const cloneProject = /^[a-z][a-z0-9+.-]*:\/\//i.test(repositoryPath.trim());

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const form = new FormData(event.currentTarget);
    try {
      if (modal === 'project') {
        const result = await (cloneProject
          ? api<{cwd: string}>('/api/projects/clone', { url: form.get('cwd') })
          : api<{cwd: string}>('/api/projects', { cwd: form.get('cwd') }));
        selectProject(result.cwd);
      } else {
        const result = await api<{id: string}>('/api/runs', { ...Object.fromEntries(form.entries()),
          cwd: activeProject, approval: form.has('approval'), reviewReport: form.has('reviewReport') });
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

  return <div className={sidebarOpen ? "shell" : "shell sidebar-closed"}>
    <aside className="rail" id="workspace-sidebar" hidden={!sidebarOpen}>
      <div className="brand"><div className="brand-mark" aria-hidden="true">›_</div><div><strong>Codex</strong><small>{t('WORKSPACE')}</small></div></div>
      <div className="rail-section">
        <span className="rail-label">{t('WORKSPACE')}</span>
        <button className={'nav ' + (view === 'board' ? 'current' : '')} onClick={() => setView('board')}><span aria-hidden="true">▦</span> {t('Task board')}</button>
        <button className={'nav ' + (view === 'activity' ? 'current' : '')} onClick={() => {
          setView('activity');
          if (!selectedRun && runs[0]) setSelected(runs[0].id);
        }}><span aria-hidden="true">≋</span> {t('Run activity')}</button>
        <button className={'nav ' + (view === 'reports' ? 'current' : '')} onClick={() => setView('reports')}><span aria-hidden="true">▤</span> {t('PM reports')}</button>
        <button className={'nav ' + (view === 'workflows' ? 'current' : '')} onClick={() => setView('workflows')}><span aria-hidden="true">⇄</span> {t('Workflows')}</button>
      </div>
      <div className="rail-section">
        <div className="rail-projects"><span className="rail-label">{t('PROJECTS')}</span><button aria-label={t('Register project')} className="rail-add" onClick={() => { setError(''); setModal('project'); }}>+</button></div>
        {state.projects.map(path => <div key={path} className="project-row" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setProjectMenu(current => current === path ? '' : current);
        }} onKeyDown={event => {
          if (event.key === 'Escape' && projectMenu === path) { event.preventDefault(); setProjectMenu(''); }
        }}>
          <button title={path} onClick={() => { setProjectMenu(''); selectProject(path); }}
            aria-expanded={projectMenu === path}
            onContextMenu={event => { event.preventDefault(); setProjectMenu(path); }}
            onKeyDown={event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault(); setProjectMenu(path);
              }
            }}
            className={'nav project ' + (activeProject === path ? 'selected-project' : '')}><i />{title(path)}</button>
          {projectMenu === path && <div className="project-menu">
            <button type="button" className="secondary" autoFocus onClick={() => void unregisterProject(path)}>
              {t('Unregister project')}
            </button>
          </div>}
        </div>)}
        {!state.projects.length && <button className="nav" onClick={() => { setError(''); setModal('project'); }}>+ {t('Register a project')}</button>}
      </div>
      <div className="rail-footer"><i /> {t('Local workspace')}</div>
    </aside>
    <main>
      <header className="top">
        <div className="top-start">
          <button type="button" className="sidebar-toggle" aria-label={sidebarLabel} title={sidebarLabel}
            aria-controls="workspace-sidebar" aria-expanded={sidebarOpen}
            onClick={() => {
              setProjectMenu('');
              setSidebarOpen(open => !open);
            }}>
            <svg width="30" height="28" viewBox="0 0 30 28" fill="none" aria-hidden="true">
              <rect x="2" y="3" width="26" height="22" rx="6" stroke="currentColor" strokeWidth="2.3" />
              <path d="M11 3v22" stroke="currentColor" strokeWidth="2.3" />
            </svg>
          </button>
          <div>{t('Workspace')} <span>/</span> <strong>{activeProject ? title(activeProject) : t('Projects')}</strong></div>
        </div>
        <div className="top-controls">
          <select aria-label={t('Language')} value={language} onChange={event => setLanguage(event.target.value as Language)}>
            <option value="ko" lang="ko">한국어</option>
            <option value="en" lang="en">English</option>
          </select>
          <span className={'connection ' + (connected ? 'online' : '')}><i />{connected ? t('Live') : t('Reconnecting')}</span>
        </div>
      </header>
      <div className="content">
        <div className="heading">
          <div><div className="kicker">{activeProject ? t('PROJECT OVERVIEW') : t('WORKSPACE OVERVIEW')}</div>
            <h1>{view === 'board' ? t('Task board') : view === 'activity' ? t('Run activity') : view === 'reports' ? t('PM reports') : t('Workflows')}</h1>
          </div>
          {(view !== 'reports' && (view !== 'workflows' || !activeProject)) && <button className="primary" onClick={() => { setError(''); if (activeProject) openTaskDialog(); else setModal('project'); }}>
            <b aria-hidden="true">+</b> {activeProject ? t('New task') : t('Register project')}
          </button>}
        </div>
        {error && !modal && <div className="error" role="alert">{t(error)}<button onClick={() => setError('')} aria-label={t('Dismiss error')}>×</button></div>}
        {activeProject && view === 'board' && <ProjectBriefForm key={activeProject} cwd={activeProject} />}
        {view === 'reports' ? <ReportLibrary key={activeProject} cwd={activeProject} t={t} /> : view === 'workflows' ? <WorkflowPane key={activeProject} cwd={activeProject}
          workflows={state.workflows.filter(workflow => workflow.cwd === activeProject)} active={state.activeWorkflow}
          blocked={!!state.activeId} pausing={!!state.pausing} sequence={state.sequence} refresh={refresh} stream={stream} /> : <>
        {view === 'board' && <>
          <section aria-label={t('Project metrics')} className="metrics">
            {labels.map(([label, value, tone]) => <article key={tone} className={'metric ' + tone}>
              <span>{t(label)}</span><strong>{value}</strong>
              {tone === 'completion' && <progress aria-label={t('Completion')} max={100} value={progress} />}
            </article>)}
          </section>
          <section aria-label={t('Kanban board')} className="board">
            {columns.map(column => {
              const cards = runs.filter(column.check);
              return <section className={'column ' + column.tone} key={column.tone}>
                <header><i /><h2>{t(column.label)}</h2><span>{cards.length}</span></header>
                {cards.length ? cards.map(run => <button className={['card', selectedRun?.id === run.id && 'selected-card',
                    run.id === reviewReportId && 'review-report-card'].filter(Boolean).join(' ')}
                  key={run.id} onClick={() => {
                    setSelected(run.id);
                    setTab(run.id === reviewReportId ? 'sessions' : 'activity');
                  }} aria-pressed={selectedRun?.id === run.id}>
                  {run.id === reviewReportId && <span className="review-report-label">{t('PM report to review')}</span>}
                  <Badge status={run.id === state.activeId ? 'running' : run.status} />
                  <span className="card-title">{run.prompts[0]}</span>
                  <span className="card-agent"><i />{run.agentName}<span>·</span>{t(run.role)}</span>
                </button>) : <div className="empty-column">{t('No tasks')}</div>}
              </section>;
            })}
          </section>
        </>}
        {view === 'activity' && !!runs.length && <label className="choose">{t('Task')}
          <select value={selectedRun?.id || ''} onChange={event => setSelected(event.target.value)}>
            <option value="">{t('Select a task')}</option>
            {runs.map(run => <option value={run.id} key={run.id}>{run.prompts[0].slice(0, 100)}</option>)}
          </select>
        </label>}
        <section className="inspector" aria-label={t('Task details')}>
          <div className="inspect-head">
            <div><div className="kicker">{t('RUN INSPECTOR')}</div><h2>{selectedRun ? selectedRun.prompts[0] : t('Task details')}</h2></div>
            {selectedRun && <Badge status={selectedRun.status} />}
          </div>
          {!selectedRun ? <div className="empty-detail">{activeProject ? t('Select a task to inspect its session, activity, and results.') : t('Register a local Git repository to create a task.')}</div> : <>
            <div className="inspect-actions">
              {selectedRun.status === 'awaiting_approval' && <>
                <button className="primary" disabled={busy} onClick={() => action(selectedRun.id, 'approve')}>{t('Approve')}</button>
                <button className="secondary" disabled={busy} onClick={() => action(selectedRun.id, 'reject')}>{t('Reject')}</button>
              </>}
              {selectedRun.id === state.activeId &&
                <button className="secondary" disabled={busy || state.pausing} onClick={() => action(selectedRun.id, 'pause')}>
                  {state.pausing ? t('Pausing after turn…') : t('Pause after turn')}
                </button>}
              {selectedRun.id !== state.activeId && ['ready', 'paused', 'needs_review', 'running'].includes(selectedRun.status) &&
                <button className="primary" disabled={busy || !!state.activeId} onClick={() => action(selectedRun.id, 'resume')}>
                  {selectedRun.status === 'ready' ? t('Run task') : t('Resume')}
                </button>}
            </div>
            <div className="run-data">
              <div><span>{t('Agent')}</span><strong>{selectedRun.agentName}</strong><small>{t(selectedRun.role)}</small></div>
              <div><span>{t('Model')}</span><strong>{runtimeModel ?? selectedRun.model ?? t('Default')}</strong><small>Codex App Server</small></div>
              <div><span>{t('Context')}</span><strong>{latestUsage ? latestUsage.percent.toFixed(1) + '%' : '—'}</strong>
                <small>{latestUsage ? number(latestUsage.tokens) + ' / ' + number(latestUsage.window) : t('No usage reported')}</small></div>
              <div><span>{t('Compactions')}</span><strong>{compactions ?? 0} / {selectedRun.settings.maxCompactions}</strong>
                <small>{selectedRun.settings.threshold}% {t('threshold')}</small></div>
            </div>
            {selectedRun.status === 'completed' && tab !== 'sessions' &&
              <button className="primary" onClick={() => setTab('sessions')}>{t('View results')}</button>}
            <div className="tabs">
              <button className={tab === 'activity' ? 'active-tab' : ''} onClick={() => setTab('activity')}>{t('Activity')}</button>
              <button className={tab === 'sessions' ? 'active-tab' : ''} onClick={() => setTab('sessions')}>{t('Sessions & results')}</button>
            </div>
            {tab === 'activity' ? <div className="inspect-body">
              {state.activeId === selectedRun.id && stream?.runId === selectedRun.id &&
                <div className="output" aria-label={t('Live model response')}>{stream.text}</div>}
              <div className="timeline">
                {[...activity].reverse().map(event => <div key={event.sequence}><time>{new Date(event.at.replace(' ', 'T') + 'Z').toLocaleTimeString([], { hour12: false })}</time>
                  <i /><strong>{t(eventLabels[event.method])}</strong><span>{activityText(event, t)}</span></div>)}
                {!activity.length && <p>{t('No execution events yet.')}</p>}
              </div>
            </div> : <div className="inspect-body">
              <div className="results">
                <h3>{t('Results')}</h3>
                {Array.isArray(reportChecks) &&
                  <ReportChecks checks={reportChecks} requestedReview={inspected?.reviewReport === true} t={t} />}
                {inspected?.reportPath && inspected.role === 'PM' && inspected.status === 'completed' &&
                  <button type="button" className="secondary" onClick={async () => {
                    try {
                      await api('/api/projects/reports', { cwd: activeProject, id: inspected.id });
                      setError('');
                      setView('reports');
                    } catch (reason) { setError((reason as Error).message); }
                  }}>{t('Add to PM reports')}</button>}
                {inspected?.reportPath
                  ? <SavedReport key={selectedRun.id} runId={selectedRun.id} path={inspected.reportPath} t={t}
                      fallback={reportSummary(inspected.operations.findLast(operation => operation.answer)?.answer ?? '')} />
                  : inspected?.operations.filter(operation => operation.answer).map(operation =>
                    <MarkdownResult key={operation.position} text={operation.answer ?? ''} />)}
                {!inspected?.reportPath && !inspected?.operations.some(operation => operation.answer) && <p>{t('No model results yet.')}</p>}
                <h3>{t('Sessions')}</h3>
                {inspected?.operations.filter(operation => operation.kind === 'start').map(operation => <code key={operation.position}>{operation.remoteId ?? t('Pending')}</code>)}
                {!inspected?.operations.some(operation => operation.kind === 'start') && <p>{t('No sessions yet.')}</p>}
                {inspected?.handoffs.map(handoff => <p key={handoff.previousThreadId}>{handoff.stage === 2 ? t('Resumed') : t('Pending')}
                  {' · '}{shortId(handoff.previousThreadId)} → {handoff.nextThreadId ? shortId(handoff.nextThreadId) : t('pending')}</p>)}
                {activity.filter(event => event.method === 'command/result').map(event => <p key={event.sequence}>{activityText(event, t)}</p>)}
              </div>
            </div>}
          </>}
        </section>
        </>}
      </div>
    </main>
    {modal && <div className="backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) closeDialog(); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <header><h2 id="dialog-title">{modal === 'project' ? t('Register project') : t('New task')}</h2>
          <button className="close" aria-label={t('Close dialog')} disabled={busy} onClick={closeDialog}>×</button></header>
        <form onSubmit={submit}>
          {modal === 'project' ? <>
            {!!repositories?.length && <label>{t('Git repositories in ~/dev/github')}
              <select value={repositories.some(repo => repo.cwd === repositoryPath) ? repositoryPath : ''}
                onChange={event => setRepositoryPath(event.target.value)}>
                <option value="">{t('Choose a repository')}</option>
                {repositories.map(repo => {
                  const registered = state.projects.includes(repo.cwd);
                  return <option key={repo.cwd} value={repo.cwd} disabled={registered}>
                    {repo.name}{registered ? ' · ' + t('Already registered') : ''}
                  </option>;
                })}
              </select>
            </label>}
            <p role="status" hidden={!!repositories?.length}>{discoveryFailed ? t('Could not load local repositories.')
              : repositories ? t('No Git repositories found in ~/dev/github.') : t('Looking for local repositories…')}</p>
            <label>{t('Local Git path or GitHub HTTPS URL')}<input name="cwd" placeholder={t('/path/to/repository or https://github.com/owner/repo.git')} required
              value={repositoryPath} onChange={event => setRepositoryPath(event.target.value)} /></label>
          </> : <>
            <div className="fields"><label>{t('Agent name')}<input name="agentName" defaultValue="Codex" maxLength={60} /></label>
              <label>{t('Role')}<select name="role" value={taskRole}
                onChange={event => setTaskRole(event.target.value as typeof taskRole)}>{taskRoles.map(role => <option key={role} value={role}>{t(role)}</option>)}</select></label></div>
            {taskRole === 'PM' && <label className="checkbox">
              <input type="checkbox" name="reviewReport" /> {t('Submit as final report for review')}
            </label>}
            <label>{t('Task-specific request')}<textarea name="goal" rows={3} maxLength={20000} autoFocus
              value={taskGoal} onChange={event => setTaskGoal(event.target.value)}
              aria-describedby={!taskGoal ? 'task-example' : undefined}
              onKeyDown={event => {
                if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
                  && !event.nativeEvent.isComposing && !taskGoal) {
                  event.preventDefault(); setTaskGoal(taskExample);
                }
              }} /></label>
            {!taskGoal && <div id="task-example" className="task-example">
              <strong>{t('Example prompt')}</strong>
              <p>{taskExample}</p>
              <button type="button" className="secondary" onClick={() => setTaskGoal(taskExample)}>{t('Use example (Tab)')}</button>
            </div>}
            <label>{t('Follow-up')} <small>{t('Optional')}</small><textarea name="followUp" rows={2} maxLength={15000} /></label>
            <label>{t('Model')}<input name="model" placeholder={t('Codex default')} maxLength={100} /></label>
            <div className="fields"><label>{t('Context threshold (%)')}<input name="threshold" type="number" min="0.01" max="100" step="any" defaultValue="40" required /></label>
              <label>{t('Compaction limit')}<input name="maxCompactions" type="number" min="0" step="1" defaultValue="5" required /></label></div>
            <label className="checkbox"><input name="approval" type="checkbox" /> {t('Require approval before execution')}</label>
          </>}
          {error && <div className="error" role="alert">{t(error)}</div>}
          <footer><button className="secondary" type="button" disabled={busy} onClick={closeDialog}>{t('Cancel')}</button>
            <button className="primary" disabled={busy}>{busy ? t(modal === 'project' && cloneProject ? 'Cloning…' : 'Saving…') : modal === 'project' ? t(cloneProject ? 'Clone and register' : 'Register') : t('Create task')}</button></footer>
        </form>
      </section>
    </div>}
  </div>;
}

function activityText(event: Event, t: Translate) {
  const data = event.data;
  if (event.method === 'report/saved') return String(data.path);
  if (data.reason) return t(String(data.reason));
  if (event.method === 'command/result') return t('Shell check') + ' · ' + statusLabel(t, String(data.status)) +
    (typeof data.exitCode === 'number' ? ' · ' + t('exit') + ' ' + data.exitCode : '');
  if (typeof data.status === 'string') return statusLabel(t, data.status);
  if (typeof data.state === 'string') return data.state.replaceAll('-', ' ');
  if (typeof data.compactions === 'number' && event.method === 'context/compactionCompleted') return String(data.compactions);
  if (typeof data.threadId === 'string') return t('Session') + ' ' + shortId(data.threadId);
  return '';
}

createRoot(document.getElementById('root')!).render(<Dashboard />);
