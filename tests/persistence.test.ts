import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store, lockRunner } from '../src/store.ts';

const worker = fileURLToPath(new URL('./fixtures/worker.ts', import.meta.url));
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = new Store(directory);
  const { id } = database.createRun(directory, ['goal'], { threshold: 1, maxCompactions: 0 });
  database.close();
  return {
    directory, id,
    run: (crash = '') => spawnSync(process.execPath, [worker, directory, id, crash], { encoding: 'utf8' }),
    inspect: () => {
      const db = new Store(directory);
      try { return db.report(id); } finally { db.close(); }
    },
    external: () => readFileSync(join(directory, 'remote.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line).method),
  };
}

test('schema, project decisions, and exclusive runner lease survive reopening', t => {
  const { directory, id } = fixture(t);
  const unlock = lockRunner(directory);
  try { assert.throws(() => lockRunner(directory), /locked/); } finally { unlock(); }
  const db = new Store(directory);
  assert.equal(db.addDecision(directory, 'Retain read-only execution'), 1);
  db.close();
  const reopened = new Store(directory);
  try {
    assert.equal(reopened.run(id).prompts[0], 'goal');
    const report = reopened.report();
    assert.ok('decisions' in report && report.decisions?.[0].body === 'Retain read-only execution');
    assert.equal(statSync(join(directory, 'workspace.sqlite')).mode & 0o777, 0o600);
  } finally { reopened.close(); }
});

test('SIGKILL after handoff preparation only starts the missing new thread', t => {
  const { run, inspect, external } = fixture(t);
  assert.equal(run('prepared').signal, 'SIGKILL');
  assert.deepEqual(external(), ['start', 'work']);
  const resumed = run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(external(), ['start', 'work', 'start', 'work']);
  assert.equal(inspect().status, 'completed');
  assert.equal(run().status, 0);
  assert.deepEqual(external(), ['start', 'work', 'start', 'work']);
});

test('SIGKILL after resumed turn starts reconciles its persisted result without dispatching it twice', t => {
  const { run, inspect, external } = fixture(t);
  assert.equal(run('accepted').signal, 'SIGKILL');
  const resumed = run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(external(), ['start', 'work', 'start', 'work']);
  const report = inspect();
  assert.equal(report.status, 'completed');
  assert.ok('handoffs' in report && report.handoffs?.[0].stage === 2);
});

test('unconfirmed turn pauses for review without submitting it again', t => {
  const { run, inspect, external } = fixture(t);
  assert.equal(run('unconfirmed').signal, 'SIGKILL');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires review.*inProgress/);
  assert.equal(inspect().status, 'needs_review');
  assert.deepEqual(external(), ['start', 'work', 'start', 'work']);
});

test('lost work acknowledgement can be matched by the saved client turn ID', t => {
  const { run, inspect, external } = fixture(t);
  assert.equal(run('missing-ack').signal, 'SIGKILL');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(inspect().status, 'completed');
  assert.deepEqual(external(), ['start', 'work', 'start', 'work']);
});
