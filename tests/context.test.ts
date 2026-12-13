import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContextManager, contextSettings, type Handoff } from '../src/context.ts';
import { readUsage, type WorkTurn } from '../src/runtime.ts';

function work(id: string, percent = 40): WorkTurn {
  return { id, answer: 'Continue the outstanding check', usage: { tokens: percent, window: 100, percent } };
}

function fixture(settings = contextSettings(), compactGate?: () => Promise<string>) {
  const calls: string[] = [];
  const checkpoints: Handoff[] = [];
  const manager = new ContextManager({
    compact: async id => {
      calls.push('compact:' + id);
      return compactGate ? compactGate() : 'compaction';
    },
    start: async () => {
      calls.push('start');
      return 'new';
    },
    work: async (id, prompt) => {
      calls.push('work:' + id);
      assert.match(prompt, /Original goal/);
      assert.match(prompt, /Continue the outstanding check/);
      assert.doesNotMatch(prompt, /unsent user request/);
      return work('resumed');
    },
  }, 'old', 'Original goal', settings, async handoff => {
    calls.push('save:' + handoff.state);
    checkpoints.push(handoff);
  }, () => {});
  return { manager, calls, checkpoints };
}

test('defaults, custom settings, and malformed usage', () => {
  assert.deepEqual(contextSettings(), { threshold: 40, maxCompactions: 5 });
  assert.deepEqual(contextSettings('12.5', '0'), { threshold: 12.5, maxCompactions: 0 });
  for (const [threshold, limit] of [['0', '5'], ['101', '5'], ['40', ' '], ['40', '-1'], ['40', '2.5']]) {
    assert.throws(() => contextSettings(threshold, limit));
  }
  const event = { method: 'thread/tokenUsage/updated' };
  assert.equal(readUsage(event), null);
  assert.equal(readUsage({ ...event, params: { tokenUsage: { total: { totalTokens: 70 }, modelContextWindow: 100 } } }), null);
  assert.deepEqual(readUsage({ ...event, params: { tokenUsage: { last: { totalTokens: 40 }, modelContextWindow: 100 } } }),
    { tokens: 40, window: 100, percent: 40 });
});

test('default threshold and five successful compressions, then handoff and resume', async () => {
  const { manager, calls, checkpoints } = fixture();
  await manager.checkpoint('old', 'unknown', { ...work('unknown'), usage: null }, []);
  await manager.checkpoint('old', 'below', work('below', 39), []);
  for (let index = 0; index < 5; index++) {
    await manager.checkpoint('old', 'task', work('task-' + index), []);
  }
  assert.deepEqual(calls, Array(5).fill('compact:old'));
  await manager.checkpoint('old', 'task', work('above'), ['unsent user request']);
  assert.deepEqual(calls.slice(5), ['save:prepared', 'start', 'save:thread-created', 'work:new', 'save:resumed']);
  assert.equal(checkpoints[0].previousCompactions, 5);
  assert.deepEqual(checkpoints[0].pendingPrompts, ['unsent user request']);
  assert.equal(checkpoints.at(-1)?.resumedTurnId, 'resumed');
  assert.equal(checkpoints.at(-1)?.steps.at(-1)?.turn.answer, 'Continue the outstanding check');
  assert.equal(manager.currentThread(), 'new');
  await manager.checkpoint('old', 'stale', work('stale'), []);
  await manager.checkpoint('new', 'new work', work('new-work'), []);
  assert.equal(calls.at(-1), 'compact:new');
});

test('duplicate events and overlapping checkpoints cannot issue a second compaction', async () => {
  const gate = Promise.withResolvers<string>();
  const { manager, calls } = fixture(contextSettings('25', '2'), () => gate.promise);
  const first = manager.checkpoint('old', 'task', work('a'), []);
  await manager.checkpoint('old', 'task', work('a'), []);
  await assert.rejects(manager.checkpoint('old', 'task', work('b'), []), /in progress/);
  gate.resolve('compaction');
  await first;
  await manager.checkpoint('old', 'task', work('a'), []);
  assert.deepEqual(calls, ['compact:old']);
});

test('an uncertain compaction failure stops further operations', async () => {
  const { manager, calls } = fixture(contextSettings(), async () => { throw Error('Timed out'); });
  await assert.rejects(manager.checkpoint('old', 'task', work('a'), []), /Timed out/);
  await assert.rejects(manager.checkpoint('old', 'task', work('b'), []), /unresolved/);
  assert.equal(manager.currentThread(), 'old');
  assert.deepEqual(calls, ['compact:old']);
});

test('failed resume preserves the pre-resume checkpoint', async () => {
  const saves: Handoff[] = [];
  const manager = new ContextManager({
    compact: async () => { throw Error('Unexpected compaction'); },
    start: async () => 'new',
    work: async () => { throw Error('Resume failed'); },
  }, 'old', 'Original goal', contextSettings('40', '0'), async handoff => { saves.push(handoff); }, () => {});
  await assert.rejects(manager.checkpoint('old', 'task', work('a'), []), /Resume failed/);
  assert.deepEqual(saves.map(save => save.state), ['prepared', 'thread-created']);
  assert.equal(saves[1].nextThreadId, 'new');
  assert.equal(manager.currentThread(), 'old');
});
