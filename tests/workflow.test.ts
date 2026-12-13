import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store, type Run } from '../src/store.ts';
import { roles, type Role, type Profile, type Task, type Workflow } from '../src/workflow-types.ts';
import { executeWorkflow, parseTasks } from '../src/workflow.ts';
import { git, gitHead, Worktrees } from '../src/worktrees.ts';

const tasks: Task[] = [
  { id: 'a', title: 'Write a', files: ['a.txt'], dependsOn: [] },
  { id: 'b', title: 'Write b', files: ['b.txt'], dependsOn: [] },
  { id: 'c', title: 'Read both prerequisites', files: ['c.txt'], dependsOn: ['a', 'b'] },
];

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-workflow-test-'));
  const repository = join(directory, 'repo');
  await mkdir(repository);
  await git(repository, 'init', '-q', '-b', 'main');
  await writeFile(join(repository, 'README.md'), 'Workflow fixture\n');
  await git(repository, 'add', 'README.md');
  await git(repository, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base');
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.register(repository);
  const profiles = Object.fromEntries(store.profiles(repository).map(profile => [profile.role, profile])) as Record<Role, Profile>;
  const workflow: Workflow = {
    id: randomUUID(), cwd: repository, goal: 'Exercise role handoff', base: await gitHead(repository),
    status: 'ready', approved: false, profiles, maxRetries: 1,
    settings: { threshold: 40, maxCompactions: 5 }, stages: {}, attempt: 0,
  };
  store.saveWorkflow(workflow);
  const record = (run: Run, answer: string) => {
    const operation = store.begin(run.id, 1, 'work', '[]');
    store.complete(run.id, operation, { id: operation, usage: null, answer, finalAnswer: answer });
    store.setStatus(run.id, 'completed');
  };
  return { directory, repository, store, workflow, record };
}

test('PM graph rejects overlaps, unsafe paths and dependency cycles', () => {
  assert.deepEqual(parseTasks(JSON.stringify({ tasks })), tasks);
  assert.throws(() => parseTasks(JSON.stringify({ tasks: [tasks[0], { ...tasks[1], files: ['A.txt'] }] })), /ownership/);
  assert.throws(() => parseTasks(JSON.stringify({ tasks: [{ ...tasks[0], files: ['../a.txt'] }] })), /relative/);
  assert.throws(() => parseTasks(JSON.stringify({ tasks: [{ ...tasks[0], dependsOn: ['missing'] }] })), /dependency/);
  assert.throws(() => parseTasks(JSON.stringify({
    tasks: [{ ...tasks[0], dependsOn: ['b'] }, { ...tasks[1], dependsOn: ['a'] }],
  })), /cycle/);
});

test('profiles can be edited and removed while workflows keep their snapshots', async t => {
  const { repository, store, workflow } = await fixture(t);
  assert.deepEqual(store.profiles(repository).map(profile => profile.role), [...roles]);
  const profile = { ...workflow.profiles.Developer, name: 'Frontend', model: 'configured-model' };
  store.saveProfile(repository, profile);
  assert.equal(store.profiles(repository).find(item => item.id === profile.id)?.model, 'configured-model');
  assert.equal(store.deleteProfile(repository, profile.id), true);
  assert.ok(!store.profiles(repository).some(item => item.id === profile.id));
  assert.equal(store.workflow(workflow.id)?.profiles.Developer.name, 'Developer');
});

test('approval, parallel independent tasks, dependency ordering, repair and final verification', async t => {
  const { repository, directory, store, workflow, record } = await fixture(t);
  const parallel = Promise.withResolvers<void>();
  const started: string[] = [];
  let qa = 0;
  const runner: Parameters<typeof executeWorkflow>[3] = async (run, options) => {
    assert.match(options.developerInstructions ?? '', new RegExp(workflow.profiles[run.role as Role].prompt.slice(0, 12)));
    if (run.role === 'Planner') record(run, 'Acceptance: all files and tests pass');
    if (run.role === 'PM') {
      assert.match(run.prompts[0], /Acceptance: all files/);
      assert.ok(options.outputSchema);
      record(run, JSON.stringify({ tasks }));
    }
    if (run.role === 'Developer') {
      assert.equal(options.write, true);
      assert.ok(run.executionCwd);
      const cwd = run.executionCwd;
      if (run.prompts[0].includes('Task: Write a') || run.prompts[0].includes('Task: Write b')) {
        const file = run.prompts[0].includes('Task: Write a') ? 'a' : 'b';
        started.push(file);
        if (started.length === 2) parallel.resolve();
        await Promise.race([parallel.promise, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Tasks did not run in parallel')), 1000);
          timer.unref();
        })]);
        await writeFile(join(cwd, file + '.txt'), file + '\n');
      } else if (run.prompts[0].includes('Task: Read both prerequisites')) {
        assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'a\n');
        assert.equal(await readFile(join(cwd, 'b.txt'), 'utf8'), 'b\n');
        await writeFile(join(cwd, 'c.txt'), 'needs fixing\n');
      } else {
        assert.match(run.prompts[0], /Fix the QA findings: fix c/);
        await writeFile(join(cwd, 'c.txt'), 'fixed\n');
      }
      record(run, 'Implemented owned files');
    }
    if (run.role === 'QA') {
      qa++;
      assert.ok(run.executionCwd);
      const text = await readFile(join(run.executionCwd, 'c.txt'), 'utf8');
      const passed = text === 'fixed\n';
      if (passed) store.recordEvent(run.id, 'command/result', { status: 'completed', exitCode: 0 });
      record(run, JSON.stringify({ passed, summary: passed ? 'checks passed' : 'fix c' }));
    }
  };

  await executeWorkflow(store, workflow, directory, runner);
  assert.equal(workflow.status, 'awaiting_approval');
  assert.deepEqual(started, []);
  workflow.approved = true;
  workflow.status = 'ready';
  store.saveWorkflow(workflow);
  await executeWorkflow(store, workflow, directory, runner);
  assert.equal(workflow.status, 'completed', workflow.error);
  assert.equal(workflow.attempt, 1);
  assert.equal(qa, 3);
  assert.equal(await gitHead(repository), workflow.base);
  assert.equal(await git(repository, 'status', '--porcelain'), '');
  assert.ok(workflow.artifact);
  assert.equal(await readFile(join(workflow.artifact.cwd, 'c.txt'), 'utf8'), 'fixed\n');
  assert.equal(Object.values(workflow.stages).length, new Set(Object.values(workflow.stages).map(step => step.runId)).size);
  assert.equal(store.dashboard().runs.length, 0);
});

test('unapproved changes stay isolated and stop before QA', async t => {
  const { repository, directory, store, workflow, record } = await fixture(t);
  workflow.tasks = [tasks[0]];
  workflow.approved = true;
  await executeWorkflow(store, workflow, directory, async run => {
    if (run.role === 'Developer') {
      assert.ok(run.executionCwd);
      await writeFile(join(run.executionCwd, 'README.md'), 'out of scope');
    }
    record(run, 'done');
  });
  assert.equal(workflow.status, 'needs_review');
  assert.match(workflow.error ?? '', /outside approved task ownership/);
  assert.ok(!workflow.stages['qa-0']);
  assert.equal(await gitHead(repository), workflow.base);
  assert.equal(await git(repository, 'status', '--porcelain'), '');
});

test('unsubstantiated QA pass consumes the bounded repair budget', async t => {
  const { directory, store, workflow, record } = await fixture(t);
  workflow.tasks = [tasks[0]];
  workflow.approved = true;
  await executeWorkflow(store, workflow, directory, async run => {
    record(run, run.role === 'QA' ? '{"passed":true,"summary":"Claimed success"}' : 'done');
  });
  assert.equal(workflow.status, 'failed');
  assert.equal(workflow.attempt, 1);
  assert.match(workflow.review?.summary ?? '', /No successful shell check/);
  assert.ok(!workflow.stages['verify-1']);
});

test('a cherry-pick recovered before its checkpoint is recognized without replaying it', async t => {
  const { repository, directory, workflow } = await fixture(t);
  const checkouts = new Worktrees(directory, repository, workflow.id);
  const integration = await checkouts.open('integration', workflow.base);
  const task = await checkouts.open('dev-a', workflow.base);
  await writeFile(join(task.cwd, 'a.txt'), 'owned');
  const commit = await checkouts.commit(task.cwd, 'dev-a', workflow.base, ['a.txt']);
  assert.ok(commit);
  const integrated = await checkouts.integrate(integration.cwd, commit, workflow.base);
  assert.equal(await checkouts.integrate(integration.cwd, commit, workflow.base), integrated);
  await assert.rejects(checkouts.integrate(integration.cwd, null, workflow.base), /outside the recorded workflow/);
  assert.equal((await git(integration.cwd, 'rev-list', '--count', 'HEAD')).trim(), '2');
});
