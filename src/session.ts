import { CodexClient, type RuntimeEvent } from './codex.ts';
import { Runtime, type RuntimeOptions } from './runtime.ts';

type Account = { account: { type: string } | null; requiresOpenaiAuth: boolean };

export async function withRuntime<T>(cwd: string, needsModel: boolean, use: (runtime: Runtime) => Promise<T>,
  log: (entry: object) => void, model?: string, signal?: AbortSignal, options?: RuntimeOptions) {
  const client = new CodexClient(process.env.CODEX_BIN);
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort(new Error('Interrupted'));
  const disconnected = (error: Error) => cancelled.abort(error);
  process.once('SIGINT', interrupt);
  const abort = () => cancelled.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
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
    return await use(new Runtime(client, cwd, cancelled.signal, log, model, options));
  } finally {
    process.off('SIGINT', interrupt);
    signal?.removeEventListener('abort', abort);
    client.off('event', printEvent);
    client.off('disconnect', disconnected);
    client.close();
  }
}
