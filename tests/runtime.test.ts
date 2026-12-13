import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Runtime } from '../src/runtime.ts';

class FakeClient extends EventEmitter {
  handle: (method: string, params: object) => unknown = () => ({});
  async request<T>(method: string, params: object): Promise<T> {
    return this.handle(method, params) as T;
  }
  event(method: string, params: object, threadId = 'thread') {
    this.emit('event', { method, params: { threadId, ...params } });
  }
}

test('work correlates the server reply with early notifications for the owning turn', async () => {
  const client = new FakeClient();
  client.handle = method => {
    assert.equal(method, 'turn/start');
    const turn = { id: 'work', status: 'completed' };
    client.event('item/completed', { turnId: turn.id, item: { type: 'agentMessage', id: 'item', text: 'reported' } });
    client.event('thread/tokenUsage/updated', { turnId: turn.id, tokenUsage: { last: { totalTokens: 400 }, modelContextWindow: 1000 } });
    client.event('thread/tokenUsage/updated', { turnId: turn.id, tokenUsage: { last: { totalTokens: 990 }, modelContextWindow: 1000 } }, 'other');
    client.event('turn/completed', { turn });
    return { turn: { id: turn.id, status: 'inProgress' } };
  };
  const runtime = new Runtime(client, '/tmp', new AbortController().signal, () => {});
  assert.deepEqual(await runtime.work('thread', 'test'), {
    id: 'work', answer: 'reported', usage: { tokens: 400, window: 1000, percent: 40 },
  });
  assert.equal(client.listenerCount('event'), 0);
});

for (const [label, completionItem, status] of [
  ['matches the same item', 'one', 'completed'],
  ['rejects an unrelated item', 'two', 'completed'],
  ['rejects a failed turn', 'one', 'failed'],
]) {
  test('compaction ' + label, async () => {
    const client = new FakeClient();
    client.handle = (method, params) => {
      assert.equal(method, 'thread/compact/start');
      assert.deepEqual(params, { threadId: 'thread' });
      client.event('turn/started', { turn: { id: 'compress', status: 'inProgress' } });
      client.event('item/started', { turnId: 'compress', item: { id: 'one', type: 'contextCompaction' } });
      client.event('item/completed', { turnId: 'compress', item: { id: completionItem, type: 'contextCompaction' } });
      client.event('turn/completed', { turn: { id: 'compress', status } });
      return {};
    };
    const runtime = new Runtime(client, '/tmp', new AbortController().signal, () => {});
    if (status === 'failed') await assert.rejects(runtime.compact('thread'), /Turn failed/);
    else if (completionItem !== 'one') await assert.rejects(runtime.compact('thread'), /matching completed compaction item/);
    else assert.equal(await runtime.compact('thread'), 'compress');
    assert.equal(client.listenerCount('event'), 0);
  });
}
