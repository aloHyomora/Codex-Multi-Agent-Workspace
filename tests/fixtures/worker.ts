import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeRun } from '../../src/journal.ts';
import { Store, lockRunner } from '../../src/store.ts';

const [directory, runId, crash] = process.argv.slice(2);
const store = new Store(directory);
const unlock = lockRunner(directory);
const external = join(directory, 'remote.jsonl');
const record = (entry: object) => appendFileSync(external, JSON.stringify(entry) + '\n');
let nextThread = 0;
let nextTurn = 0;
const kill = () => process.kill(process.pid, 'SIGKILL');

try {
  await executeRun(store, store.run(runId), {
    async start(accepted) {
      const id = `thread-${process.pid}-${++nextThread}`;
      record({ method: 'start', id });
      accepted?.(id);
      return id;
    },
    async attach() {},
    async compact() {
      throw new Error('This fixture uses a zero compaction limit');
    },
    async work(threadId, prompt, hooks) {
      const id = `turn-${process.pid}-${++nextTurn}`;
      const usage = { tokens: 2, window: 100, percent: 2 };
      const rollover = prompt.startsWith('Resume the existing task');
      if (!(rollover && crash === 'missing-ack')) hooks?.accepted(id);
      hooks?.usage(usage);
      const answer = rollover ? 'RECOVERED' : 'READY';
      record({
        method: 'work', id, threadId, clientTurnId: hooks?.requestId,
        status: rollover && crash === 'unconfirmed' ? 'inProgress' : 'completed',
        items: [{ type: 'agentMessage', id: id + '-item', text: answer }],
      });
      if (rollover && (crash === 'accepted' || crash === 'unconfirmed' || crash === 'missing-ack')) kill();
      return { id, answer, usage };
    },
    async recoverTurn(threadId, locator) {
      return readFileSync(external, 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .find(entry => entry.threadId === threadId && (locator.remoteId
          ? entry.id === locator.remoteId : entry.clientTurnId === locator.requestId));
    },
  }, entry => {
    if (crash === 'prepared' && 'state' in entry && entry.state === 'prepared') kill();
  });
} finally {
  store.close();
  unlock();
}
