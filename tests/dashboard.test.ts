import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executeRun } from '../src/journal.ts';
import { Store } from '../src/store.ts';

const config = { threshold: 40, maxCompactions: 5 };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-test-'));
  const store = new Store(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const calls: string[] = [];
  const agent = {
    async start() { calls.push('start'); return 'thread'; },
    async attach() {},
    async work(_threadId: string, goal: string) {
      calls.push(goal);
      return { id: goal, answer: 'answer: ' + goal, usage: null };
    },
    async recoverTurn() { throw new Error('No recovery expected'); },
    async compact() { throw new Error('No compaction expected'); },
  };
  return { directory, store, agent, calls };
}

test('approval gates dispatch and settings survive inspection', async t => {
  const { store, directory, agent, calls } = fixture(t);
  const awaiting = store.createRun(directory, ['goal'], config, { agentName: 'QA bench', role: 'QA', model: 'requested-model' }, true);
  await assert.rejects(executeRun(store, awaiting, agent, () => {}), /not approved/);
  assert.deepEqual(calls, []);
  assert.equal(store.resolveApproval(awaiting.id, true), true);
  assert.equal(store.resolveApproval(awaiting.id, false), false);
  await executeRun(store, store.run(awaiting.id), agent, () => {});
  const detail = store.dashboardRun(awaiting.id);
  assert.equal(detail.status, 'completed');
  assert.equal(detail.model, 'requested-model');
  assert.equal(detail.role, 'QA');
  assert.equal(detail.operations.at(-1)?.answer, 'answer: goal');
  assert.equal(detail.events.filter(event => event.method === 'run/approval').length, 1);
  const denied = store.createRun(directory, ['denied'], config, undefined, true);
  assert.equal(store.resolveApproval(denied.id, false), true);
  await assert.rejects(executeRun(store, store.run(denied.id), agent, () => {}), /not approved/);
  assert.deepEqual(calls, ['start', 'goal']);
});

test('pause finishes the current work and resume dispatches only the pending work', async t => {
  const { store, directory, agent, calls } = fixture(t);
  const run = store.createRun(directory, ['first', 'follow-up'], config);
  let paused = false;
  const work = agent.work;
  agent.work = async (threadId, prompt) => {
    const result = await work(threadId, prompt);
    paused = true;
    return result;
  };
  await executeRun(store, run, agent, () => {}, () => paused);
  assert.equal(store.run(run.id).status, 'paused');
  assert.deepEqual(calls, ['start', 'first']);
  agent.work = work;
  await executeRun(store, store.run(run.id), agent, () => {});
  assert.equal(store.run(run.id).status, 'completed');
  assert.deepEqual(calls, ['start', 'first', 'follow-up']);
});


test('replayed context milestones do not duplicate dashboard events', t => {
  const { store, directory } = fixture(t);
  const run = store.createRun(directory, ['goal'], config);
  const data = { threadId: 'thread', turnId: 'turn', compactions: 1 };
  for (const method of ['context/usage', 'context/compactionCompleted', 'context/rotationCompleted']) {
    store.recordEvent(run.id, method, data);
    store.recordEvent(run.id, method, data);
  }
  store.recordEvent(run.id, 'context/usage', { ...data, turnId: 'later' });
  for (const tokens of [10, 20]) {
    store.recordEvent(run.id, 'thread/tokenUsage/updated', { ...data, tokens });
  }
  const events = store.dashboardRun(run.id).events;
  assert.equal(events.filter(event => event.method === 'context/usage').length, 2);
  assert.equal(events.filter(event => event.method === 'context/compactionCompleted').length, 1);
  assert.equal(events.filter(event => event.method === 'context/rotationCompleted').length, 1);
  assert.equal(events.filter(event => event.method === 'thread/tokenUsage/updated').length, 2);
});

test('unregistering a project hides it until re-registration and preserves its records', t => {
  const { store, directory } = fixture(t);
  const run = store.createRun(directory, ['preserve this task'], config);
  const profiles = store.profiles(directory);
  assert.equal(store.unregister(directory), true);
  assert.equal(store.unregister(directory), false);
  assert.deepEqual(store.dashboard().projects, []);
  assert.deepEqual(store.run(run.id).prompts, ['preserve this task']);
  store.register(directory);
  assert.deepEqual(store.dashboard().projects, [directory]);
  assert.deepEqual(store.profiles(directory), profiles);
});

test('project brief is persisted and a run keeps its own brief after later edits', async t => {
  const { store, directory, agent, calls } = fixture(t);
  store.register(directory);
  store.saveProjectBrief(directory, { goal: 'Shared goal', instructions: 'Use evidence' });
  const brief = store.projectBrief(directory);
  const run = store.createRun(directory, ['Inspect onboarding'], config, undefined, false, undefined, { brief });
  store.saveProjectBrief(directory, { goal: 'Later goal', instructions: '' });
  await executeRun(store, store.run(run.id), agent, () => {});
  assert.match(calls[1], /Shared goal.*Use evidence.*Inspect onboarding/s);
  assert.doesNotMatch(calls[1], /Later goal/);
  assert.equal(store.dashboardRun(run.id).prompts[0], 'Inspect onboarding');
});
