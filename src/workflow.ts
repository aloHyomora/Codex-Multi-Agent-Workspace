import { randomUUID } from 'node:crypto';
import type { Run, Store } from './store.ts';
import type { RuntimeOptions } from './runtime.ts';
import { Worktrees } from './worktrees.ts';
import type { Review, Role, Stage, Task, Workflow } from './workflow-types.ts';

const planSchema = {
  type: 'object', additionalProperties: false, required: ['tasks'],
  properties: { tasks: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['id', 'title', 'files', 'dependsOn'],
    properties: { id: { type: 'string' }, title: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } } },
  } } },
};
const reviewSchema = {
  type: 'object', additionalProperties: false, required: ['passed', 'summary'],
  properties: { passed: { type: 'boolean' }, summary: { type: 'string' } },
};

export function parseTasks(text: string): Task[] {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed?.tasks) || !parsed.tasks.length || parsed.tasks.length > 8) {
    throw new Error('The PM plan must include 1–8 tasks');
  }
  const tasks: Task[] = parsed.tasks;
  const ids = new Set<string>();
  const owners = new Set<string>();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(task.id) ||
        ids.has(task.id) || typeof task.title !== 'string' || !task.title.trim() || task.title.length > 4000 ||
        !Array.isArray(task.files) || !task.files.length || task.files.length > 32 || !Array.isArray(task.dependsOn)) {
      throw new Error('The PM plan contains an invalid or duplicate task');
    }
    ids.add(task.id);
    for (const file of task.files) {
      if (typeof file !== 'string' || file.length > 240 || /[\x00-\x1f\\]/.test(file) ||
          file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
        throw new Error('Task ownership must use exact, repository-relative file paths');
      }
      const normalized = file.normalize('NFC').toLowerCase();
      if ([...owners].some(path => path === normalized || path.startsWith(normalized + '/') || normalized.startsWith(path + '/'))) {
        throw new Error(`Conflicting file ownership: ${file}`);
      }
      owners.add(normalized);
    }
  }
  if (tasks.some(task => task.dependsOn.some(id => !ids.has(id) || id === task.id))) {
    throw new Error('The PM plan contains an invalid dependency');
  }
  const visited = new Set<string>();
  while (visited.size < tasks.length) {
    const ready = tasks.filter(task => !visited.has(task.id) && task.dependsOn.every(id => visited.has(id)));
    if (!ready.length) throw new Error('The PM plan contains a dependency cycle');
    ready.forEach(task => visited.add(task.id));
  }
  return tasks;
}

type RunRole = (run: Run, options: RuntimeOptions) => Promise<void>;
class Paused extends Error {}

export async function executeWorkflow(store: Store, workflow: Workflow, directory: string, runRole: RunRole,
  shouldPause = () => false) {
  if (!['ready', 'running', 'paused', 'needs_review'].includes(workflow.status)) return;
  const save = () => store.saveWorkflow(workflow);
  const pausePoint = () => { if (shouldPause()) throw new Paused(); };
  const goal = workflow.brief?.goal || workflow.brief?.instructions
    ? `${workflow.goal}\nProject goal: ${workflow.brief.goal}\nShared instructions: ${workflow.brief.instructions}`
    : workflow.goal;
  const checkouts = new Worktrees(directory, workflow.cwd, workflow.id);

  function stage(key: string, role: Role, base?: string): Stage {
    if (!workflow.stages[key]) {
      workflow.stages[key] = { runId: randomUUID(), role, base };
      save();
    }
    return workflow.stages[key];
  }

  async function runAgent(key: string, role: Role, cwd: string, prompt: string, options: RuntimeOptions = {}, followUps: string[] = []) {
    const entry = stage(key, role);
    const profile = workflow.profiles[role];
    const run = store.workflowRun(entry.runId) ?? store.createRun(workflow.cwd, [prompt, ...followUps], workflow.settings,
      { agentName: profile.name, role, model: profile.model }, false,
      { id: workflow.id, runId: entry.runId, executionCwd: cwd });
    if (run.status !== 'completed') {
      pausePoint();
      await runRole(run, { ...options,
        developerInstructions: profile.prompt + '\nRespect the assigned task, sandbox, and repository policy. Never push, publish, or perform deployments.' });
    }
    if (store.run(run.id).status === 'paused') throw new Paused();
    const result = store.firstResult(run.id);
    if (store.run(run.id).status !== 'completed' || !result) {
      throw new Error(`${role} run requires review: ${run.id}`);
    }
    return result.finalAnswer ?? result.answer;
  }

  async function review(key: string, cwd: string, plan: string): Promise<Review> {
    const result = JSON.parse(await runAgent(key, 'QA', cwd, [
      key.startsWith('verify') ? 'Perform final verification of this exact integrated commit.' : 'Review this integrated checkout for acceptance.',
      'Run at least one relevant local shell check. Use read-only checks or report limitations. Do not edit files.',
      'Report whether the goal and acceptance criteria pass, and explain any failure or missing test.',
      `Goal: ${goal}\nPlan: ${plan}`,
    ].join('\n'), { outputSchema: reviewSchema })) as Review;
    if (typeof result?.passed !== 'boolean' || typeof result.summary !== 'string') throw new Error('Invalid QA decision');
    if (result.passed && !store.passedCommand(workflow.stages[key].runId)) {
      return { passed: false, summary: `No successful shell check was recorded. ${result.summary}` };
    }
    return result;
  }

  async function develop(task: Task, key: string, base: string, plan: string) {
    pausePoint();
    const entry = stage(key, 'Developer', base);
    if (!entry.base) throw new Error('Missing task checkout base');
    const { cwd } = await checkouts.open(key, entry.base);
    await runAgent(key, 'Developer', cwd, [
      `Goal: ${goal}\nPlan: ${plan}\nTask: ${task.title}`,
      `Only change these exact files: ${JSON.stringify(task.files)}`,
      'Use this isolated checkout. Do not stage, commit, or change worktrees. Summarize what changed and what you checked.',
    ].join('\n'), { write: true }, key.startsWith('dev-') ? (workflow.developerFollowUps ?? []).map(instruction =>
      `Continue this assigned task only. Edit only: ${JSON.stringify(task.files)}. Do not stage, commit, or change worktrees.\n${instruction}`) : []);
    return checkouts.commit(cwd, key, entry.base, task.files);
  }

  workflow.status = 'running';
  workflow.error = undefined;
  save();
  try {
    const plan = await runAgent('plan', 'Planner', workflow.cwd,
      `Analyze this goal using committed repository state at ${workflow.base}. Do not modify files.\nGoal: ${goal}`);
    if (!workflow.tasks) {
      const allocation = await runAgent('allocate', 'PM', workflow.cwd, [
        `Goal: ${goal}\nCommitted base: ${workflow.base}\nPlanner result: ${plan}`,
        'Return tasks with short lowercase IDs, exact file paths, and dependencies by task ID. Assign every path to a single task.',
      ].join('\n'), { outputSchema: planSchema });
      workflow.tasks = parseTasks(allocation);
      workflow.status = 'awaiting_approval';
      save();
      return;
    }
    if (!workflow.approved) throw new Error('The development plan requires approval');
    pausePoint();
    const integration = await checkouts.open('integration', workflow.base);
    if (!workflow.artifact) {
      workflow.artifact = { ...integration, commit: workflow.base };
      save();
    }
    while (true) {
      pausePoint();
      if (!workflow.attempt) {
        while (workflow.tasks.some(task => !workflow.stages['dev-' + task.id]?.done)) {
          const ready = workflow.tasks.filter(task => !workflow.stages['dev-' + task.id]?.done &&
            task.dependsOn.every(id => workflow.stages['dev-' + id]?.done)).slice(0, 2);
          if (!ready.length) throw new Error('No runnable development task');
          const base = workflow.artifact.commit;
          const results = await Promise.allSettled(ready.map(task => develop(task, 'dev-' + task.id, base, plan)));
          for (let index = 0; index < ready.length; index++) {
            const result = results[index];
            if (result.status === 'rejected') continue;
            const entry = workflow.stages['dev-' + ready[index].id];
            entry.commit = result.value ?? undefined;
            save();
            const commit = await checkouts.integrate(integration.cwd, result.value, workflow.artifact.commit);
            entry.done = true;
            workflow.artifact.commit = commit;
            save();
          }
          const failure = results.find(result => result.status === 'rejected');
          if (failure?.status === 'rejected') throw failure.reason;
        }
      } else {
        const key = 'repair-' + workflow.attempt;
        if (!workflow.stages[key]?.done) {
          const task: Task = { id: key, title: `Fix the QA findings: ${workflow.revision}`,
            files: workflow.tasks.flatMap(task => task.files), dependsOn: [] };
          const result = await develop(task, key, workflow.artifact.commit, plan);
          workflow.stages[key].commit = result ?? undefined;
          save();
          workflow.artifact.commit = await checkouts.integrate(integration.cwd, result, workflow.artifact.commit);
          workflow.stages[key].done = true;
          save();
        }
      }
      pausePoint();
      await checkouts.integrate(integration.cwd, null, workflow.artifact.commit);
      const qa = await review('qa-' + workflow.attempt, integration.cwd, plan);
      workflow.review = qa.passed ? await review('verify-' + workflow.attempt, integration.cwd, plan) : qa;
      await checkouts.integrate(integration.cwd, null, workflow.artifact.commit);
      if (workflow.review.passed) {
        workflow.status = 'completed';
        break;
      }
      if (workflow.attempt >= workflow.maxRetries) {
        workflow.status = 'failed';
        break;
      }
      workflow.revision = workflow.review.summary;
      workflow.attempt++;
      save();
    }
  } catch (error) {
    workflow.status = error instanceof Paused ? 'paused' : 'needs_review';
    workflow.error = error instanceof Paused ? undefined : String((error as Error).message ?? error).slice(0, 1000);
  }
  save();
}
