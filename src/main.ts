import { realpath } from 'node:fs/promises';
import { CodexClient, type RuntimeEvent } from './codex.ts';
import { Runtime } from './runtime.ts';
import { contextSettings } from './context.ts';
import { executeRun } from './journal.ts';
import { Store, lockRunner } from './store.ts';

type Account = { account: { type: string } | null; requiresOpenaiAuth: boolean };

const log = (entry: object) => console.log(JSON.stringify(entry));

async function withRuntime(cwd: string, needsModel: boolean, use: (runtime: Runtime) => Promise<void>) {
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
    if (needsModel && account.account?.type !== 'chatgpt') {
      throw new Error('This live probe requires a ChatGPT login to avoid using API-key billing.');
    }
    await use(new Runtime(client, cwd, cancelled.signal, log));
  } finally {
    process.off('SIGINT', interrupt);
    client.off('event', printEvent);
    client.off('disconnect', disconnected);
    client.close();
  }
}

function usage(): never {
  throw new Error('Usage: node src/main.ts <cwd> [prompt] | --context <state-dir> <cwd> <prompt> [follow-up ...] | --resume <state-dir> <run-id> | --status <state-dir> [run-id] | --decision <state-dir> <cwd> <text>');
}

async function run() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) usage();
  if (!['--context', '--resume', '--status', '--decision'].includes(command)) {
    if (command.startsWith('--') || args.length > 1 || (args.length && !args[0].trim())) usage();
    await withRuntime(await realpath(command), !!args.length, async runtime => {
      if (args.length) await runtime.work(await runtime.start(), args[0]);
    });
    return;
  }

  const [directory, target, ...values] = args;
  if (!directory || (!target && command !== '--status') ||
      (command === '--context' && (!values.length || values.some(value => !value.trim()))) ||
      (command === '--decision' && (values.length !== 1 || !values[0].trim())) ||
      (['--resume', '--status'].includes(command) && values.length)) usage();
  const stateDirectory = await realpath(directory);
  const unlock = command === '--context' || command === '--resume' ? lockRunner(stateDirectory) : undefined;
  let store: Store | undefined;
  try {
    store = new Store(stateDirectory);
    if (command === '--status') {
      log(store.report(target));
    } else if (command === '--decision') {
      log({ decisionId: store.addDecision(await realpath(target), values[0]) });
    } else {
      const db = store;
      const saved = command === '--context'
        ? db.createRun(await realpath(target), values,
          contextSettings(process.env.CONTEXT_THRESHOLD, process.env.CONTEXT_MAX_COMPACTIONS))
        : db.run(target);
      log({ method: 'run/selected', runId: saved.id, status: saved.status });
      if (saved.status !== 'completed') {
        await withRuntime(saved.cwd, true, runtime => executeRun(db, saved, runtime, log));
      }
    }
  } finally {
    store?.close();
    unlock?.();
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
