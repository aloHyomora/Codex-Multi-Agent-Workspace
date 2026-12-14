import { useEffect, useState, type FormEvent } from 'react';
import { defaultPrompts, roles, type Profile, type Role, type Workflow } from '../src/workflow-types.ts';
import type { Run } from '../src/store.ts';
import { api } from './api.ts';
import { statusLabel, useTranslation, type Translate } from './i18n.ts';

type StageRun = Run & {
  operations: { position: number; kind: string; remoteId: string | null; answer: string | null }[];
  events: { sequence: number; method: string; data: Record<string, unknown> }[];
};
type Detail = Workflow & { runs: Record<string, StageRun> };

export function WorkflowPane({ cwd, workflows, active, blocked, pausing, sequence, refresh, stream }: {
  cwd: string; workflows: Workflow[]; active?: string; blocked: boolean; pausing: boolean; sequence: number;
  refresh: () => Promise<void>; stream?: { runId: string; text: string };
}) {
  const t = useTranslation();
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

  if (!cwd) return <div className="empty-detail">{t('Register a local Git project to start a workflow.')}</div>;

  return <div className="workflow-layout">
    {error && <div className="error" role="alert">{t(error)}<button onClick={() => setError('')} aria-label={t('Dismiss error')}>×</button></div>}
    <section className="inspector workflow-section" aria-label={t('Workflow runs')}>
      <header className="workflow-header"><h2>{t('Runs')}</h2>
        <button className="primary" disabled={!completeRoles} onClick={() => { setCreate(!create); setError(''); }}>{t('New workflow')}</button></header>
      {!completeRoles && <p>{t('Add an agent for each of the four roles to start a workflow.')}</p>}
      {create && <form className="workflow-form" onSubmit={add}>
        <label>{t('Task-specific request')}<textarea name="goal" rows={3} maxLength={20000} autoFocus /></label>
        <div className="fields">{roles.map(role => <label key={role}>{t(role)}
          <select name={role} required>{profiles.filter(profile => profile.role === role).map(profile =>
            <option value={profile.id} key={profile.id}>{profile.name}</option>)}</select>
        </label>)}</div>
        <div className="fields">
          <label>{t('Context threshold (%)')}<input name="threshold" type="number" min="0.01" max="100" step="any" defaultValue="40" required /></label>
          <label>{t('Compaction limit')}<input name="maxCompactions" type="number" defaultValue="5" min="0" required /></label>
          <label>{t('QA repair limit')}<input name="maxRetries" type="number" min="0" max="3" defaultValue="1" required /></label>
        </div>
        <label>{t('Developer follow-ups (optional, one per line)')}
          <textarea name="developerFollowUps" rows={3} maxLength={12000} />
          <small>{t('Each development task receives these instructions in order before QA.')}</small>
        </label>
        <button className="primary" disabled={busy}>{t('Create workflow')}</button>
      </form>}
      {!workflows.length && <p>{t('No workflows yet.')}</p>}
      {workflows.map(workflow => <button className={'card ' + (workflow.id === selected ? 'selected-card' : '')}
        key={workflow.id} aria-pressed={workflow.id === selected} onClick={() => {
          setSelected(workflow.id); setStageKey(''); setError('');
        }}>
        <span className={'badge ' + workflow.status}><i />{statusLabel(t, workflow.status)}</span><span className="card-title">{workflow.goal}</span>
      </button>)}
      {current && <div className="workflow-detail">
        <h3>{current.goal}</h3>
        <div className="workflow-actions">
          {pending && <>
            <button className="primary" disabled={busy} onClick={() => action('approve')}>{t('Approve development')}</button>
            <button className="secondary" disabled={busy} onClick={() => action('reject')}>{t('Reject plan')}</button>
          </>}
          {active === current.id && <button className="secondary" disabled={busy || pausing} onClick={() => action('pause')}>
            {pausing ? t('Pausing after turn…') : t('Pause after turn')}</button>}
          {active !== current.id && ['ready', 'running', 'paused', 'needs_review'].includes(current.status) &&
            <button className="primary" disabled={busy || blocked || !!active} onClick={() => action('start')}>
              {current.status === 'ready' ? current.approved ? t('Start development') : t('Start planning') : t('Resume workflow')}</button>}
        </div>
        {current.error && <div className="error" role="alert">{t(current.error)}</div>}
        {current.tasks && <>
          <h3>{current.approved ? t('Approved file scope') : t('Proposed file scope')}</h3>
          <div className="scope-list">{current.tasks.map(task => <div key={task.id}>
            <strong>{task.title}</strong><small>{task.dependsOn.length ? t('Depends on') + ' ' + task.dependsOn.join(', ') : t('No dependencies')}</small>
            {task.files.map(file => <code key={file}>{file}</code>)}
          </div>)}</div>
        </>}
        {!!current.developerFollowUps?.length && <>
          <h3>{t('Developer follow-ups')}</h3>
          <ol>{current.developerFollowUps.map((instruction, index) => <li key={index}>{instruction}</li>)}</ol>
        </>}
        <h3>{t('Stages')}</h3>
        <div className="workflow-stages">{Object.entries(current.stages).map(([key, entry]) => {
          const run = inspected?.runs[key];
          return <button key={key} className={'secondary ' + (stageKey === key ? 'stage-current' : '')}
            onClick={() => setStageKey(stageKey === key ? '' : key)}>{t(entry.role)} · {key}
            <small>{statusLabel(t, run?.status ?? 'queued')}</small></button>;
        })}</div>
        {!Object.keys(current.stages).length && <p>{t('No stages started.')}</p>}
        {stage && <div className="stage-detail" aria-label={t('Stage results')}>
          <h3>{stage.agentName} · {t(stage.role)}</h3>
          <small>{String(stage.events.findLast(event => typeof event.data.model === 'string')?.data.model ?? stage.model ?? t('Codex default'))}</small>
          {stage.operations.filter(operation => operation.kind === 'start').map(operation =>
            <code key={operation.position}>{operation.remoteId ?? t('Session pending')}</code>)}
          {stream?.runId === stage.id && stage.status === 'running' && <div className="output">{stream.text}</div>}
          {stage.operations.filter(operation => operation.answer).map(operation =>
            <div className="output" key={operation.position}>{operation.answer}</div>)}
          {stage.events.filter(event => ['context/usage', 'context/compactionCompleted', 'context/rotationCompleted', 'command/result'].includes(event.method))
            .map(event => <p key={event.sequence}>{stageEvent(event, t)}</p>)}
        </div>}
        {current.review && <div className="workflow-review"><h3>{current.review.passed ? t('Verified') : t('QA findings')}</h3>
          <p>{current.review.summary}</p><small>{t('Repairs used')} {current.attempt} / {current.maxRetries}</small></div>}
        {current.artifact && <div className="workflow-review"><h3>{t('Integration artifact')}</h3>
          <code>{current.artifact.branch}</code><code>{current.artifact.commit}</code><code>{current.artifact.cwd}</code></div>}
      </div>}
    </section>
    <section className="inspector workflow-section" aria-label={t('Agent settings')}>
      <header className="workflow-header"><h2>{t('Agents')}</h2>
        <button className="secondary" onClick={() => { setNewRole('Developer'); setEditor('new'); setError(''); }}>{t('Add agent')}</button></header>
      <div className="agent-list">{profiles.map(profile => <div key={profile.id}>
        <div><strong>{profile.name}</strong><small>{t(profile.role)} · {profile.model || t('Codex default')}</small></div>
        <button className="secondary" aria-label={t('Edit') + ' ' + profile.name} onClick={() => { setEditor(profile); setNewRole(profile.role); }}>{t('Edit')}</button>
      </div>)}</div>
      {editor && <form className="workflow-form" key={editor === 'new' ? editor : editor.id} onSubmit={saveAgent}>
        <label>{t('Name')}<input name="name" defaultValue={editor === 'new' ? '' : editor.name} maxLength={60} required /></label>
        <label>{t('Role')}<select name="role" value={newRole} onChange={event => setNewRole(event.target.value as Role)}>
          {roles.map(role => <option key={role} value={role}>{t(role)}</option>)}</select></label>
        <label>{t('Model')}<input name="model" defaultValue={editor === 'new' ? '' : editor.model} maxLength={100} placeholder={t('Codex default')} /></label>
        <label>{t('Role instructions')}<textarea key={editor === 'new' ? newRole : editor.id} rows={5} name="prompt"
          defaultValue={editor === 'new' ? defaultPrompts[newRole] : editor.prompt} required maxLength={8000} /></label>
        <div className="workflow-actions">
          <button className="primary" disabled={busy}>{t('Save agent')}</button>
          <button className="secondary" type="button" onClick={() => setEditor(undefined)}>{t('Cancel')}</button>
          {editor !== 'new' && <button className="secondary" type="button" disabled={busy}
            onClick={() => request(async () => { await api('/api/agents/remove', { cwd, id: editor.id }); setEditor(undefined); await loadProfiles(); })}>{t('Remove')}</button>}
        </div>
      </form>}
    </section>
  </div>;
}

function stageEvent(event: StageRun['events'][number], t: Translate) {
  const { method, data } = event;
  if (method === 'command/result') return t('Shell check') + ' · ' + statusLabel(t, String(data.status)) + (typeof data.exitCode === 'number' ? ' · ' + t('exit') + ' ' + data.exitCode : '');
  if (method === 'context/rotationCompleted') return t('Session handed off');
  if (method === 'context/compactionCompleted') return t('Compacted') + ' · ' + data.compactions;
  const usage = data.usage as { percent: number } | null;
  return usage ? `${t('Context')} · ${usage.percent.toFixed(1)}%` : t('No usage reported');
}
