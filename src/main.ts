import { mkdtemp, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexClient, type RuntimeEvent } from './codex.ts';
import { Runtime } from './runtime.ts';
import { ContextManager, contextSettings, type Handoff } from './context.ts';

type Account = { account: { type: string } | null; requiresOpenaiAuth: boolean };

const log = (entry: object) => console.log(JSON.stringify(entry));

async function run() {
  const args = process.argv.slice(2);
  const managed = args[0] === '--context';
  const outputDirectory = managed ? args[1] : undefined;
  const [directory, ...prompts] = args.slice(managed ? 2 : 0);
  if (!directory || (!managed && prompts.length > 1) ||
      (managed && (!outputDirectory || prompts.length === 0)) || prompts.some(prompt => !prompt.trim())) {
    throw new Error('Usage: node src/main.ts <cwd> [prompt] | --context <state-directory> <cwd> <prompt> [follow-up ...]');
  }

  const settings = managed && contextSettings(process.env.CONTEXT_THRESHOLD, process.env.CONTEXT_MAX_COMPACTIONS);
  const cwd = await realpath(directory);
  const client = new CodexClient(process.env.CODEX_BIN);
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort(new Error('Interrupted'));
  const disconnected = (error: Error) => cancelled.abort(error);
  process.once('SIGINT', interrupt);
  client.once('disconnect', disconnected);
  const printEvent = (event: RuntimeEvent) => {
    if (event.params?.threadId) log(event);
  };
  client.on('event', printEvent);
  try {
    await client.initialize();
    const account = await client.request<Account>('account/read', { refreshToken: false });
    log({ accountType: account.account?.type ?? null, requiresOpenaiAuth: account.requiresOpenaiAuth });
    if (!prompts.length) return;
    if (account.account?.type !== 'chatgpt') {
      throw new Error('This live probe requires a ChatGPT login to avoid using API-key billing.');
    }

    const runtime = new Runtime(client, cwd, cancelled.signal, log);
    const stateDirectory = settings && outputDirectory
      ? await mkdtemp(join(await realpath(outputDirectory), 'context-')) : undefined;
    const initialThread = await runtime.start();
    const manager = settings && stateDirectory
      ? new ContextManager(runtime, initialThread, prompts[0], settings, async (handoff: Handoff) => {
        const path = join(stateDirectory, `handoff-${handoff.previousThreadId}.json`);
        const temp = path + '.tmp';
        await writeFile(temp, JSON.stringify({ cwd, settings, ...handoff }, null, 2) + '\n', { mode: 0o600 });
        await rename(temp, path);
        log({ method: 'context/handoffSaved', state: handoff.state, path });
      }, log)
      : undefined;
    for (const [index, prompt] of prompts.entries()) {
      const threadId = manager?.currentThread() ?? initialThread;
      const turn = await runtime.work(threadId, prompt);
      await manager?.checkpoint(threadId, prompt, turn, prompts.slice(index + 1));
    }
  } finally {
    process.off('SIGINT', interrupt);
    client.off('event', printEvent);
    client.off('disconnect', disconnected);
    client.close();
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
