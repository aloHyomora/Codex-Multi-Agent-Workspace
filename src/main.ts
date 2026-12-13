import { realpath } from 'node:fs/promises';
import { once } from 'node:events';
import { CodexClient, type RuntimeEvent } from './codex.ts';

type Account = { account: { type: string } | null; requiresOpenaiAuth: boolean };
type Turn = { id: string; status: string; error?: { message: string } };

async function run() {
  const [directory, prompt, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || (prompt !== undefined && !prompt.trim())) {
    throw new Error('Usage: node src/main.ts <cwd> [prompt]');
  }

  const cwd = await realpath(directory);
  const client = new CodexClient(process.env.CODEX_BIN);
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort(new Error('Interrupted'));
  process.once('SIGINT', interrupt);
  try {
    await client.initialize();
    const account = await client.request<Account>('account/read', { refreshToken: false });
    console.log(JSON.stringify({ accountType: account.account?.type ?? null, requiresOpenaiAuth: account.requiresOpenaiAuth }));
    if (prompt === undefined) return;
    if (account.account?.type !== 'chatgpt') {
      throw new Error('This live probe requires a ChatGPT login to avoid using API-key billing.');
    }

    const { thread } = await client.request<{ thread: { id: string } }>('thread/start', {
      cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
    });
    console.log(JSON.stringify({ method: 'thread/start', threadId: thread.id }));

    const events: RuntimeEvent[] = [];
    const collect = (event: RuntimeEvent) => {
      if (event.params?.threadId !== thread.id) return;
      if (event.method === 'turn/completed') events.push(event);
      console.log(JSON.stringify(event));
    };
    client.on('event', collect);
    const disconnected = (error: Error) => cancelled.abort(error);
    client.once('disconnect', disconnected);
    try {
      const { turn } = await client.request<{ turn: Turn }>('turn/start', {
        threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }],
      });
      console.log(JSON.stringify({ method: 'turn/start', threadId: thread.id, turnId: turn.id }));
      const signal = AbortSignal.any([AbortSignal.timeout(90_000), cancelled.signal]);
      for (;;) {
        const completion = events.map(event => event.params?.turn as Turn)
          .find(completed => completed.id === turn.id);
        if (completion) {
          if (completion.status !== 'completed') {
            throw new Error(`Turn ${completion.status}: ${completion.error?.message ?? 'no error details'}`);
          }
          break;
        }
        await once(client, 'event', { signal });
      }
    } finally {
      client.off('event', collect);
      client.off('disconnect', disconnected);
    }
  } finally {
    process.off('SIGINT', interrupt);
    client.close();
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
