import { once, type EventEmitter } from 'node:events';
import type { CodexClient, RuntimeEvent } from './codex.ts';

export type Usage = { tokens: number; window: number; percent: number };
export type WorkTurn = { id: string; answer: string; finalAnswer?: string; usage: Usage | null };
export type RuntimeOptions = { developerInstructions?: string; write?: boolean; outputSchema?: object };
type TurnItem = { id: string; type: string; text?: string; phase?: string };
type Turn = { id: string; status: string; clientTurnId?: string | null; items?: TurnItem[]; error?: { message: string } };
type WorkHooks = {
  requestId: string;
  accepted: (id: string) => void;
  usage: (value: Usage | null) => void;
};
type Observation = {
  started: boolean;
  completion?: Turn;
  usage: Usage | null;
  compactionStarted: Set<string>;
  compactionCompleted: Set<string>;
  answers: Map<string, string>;
  finalAnswer?: string;
};

export function readUsage(event: RuntimeEvent): Usage | null {
  const usage = event.params?.tokenUsage as {
    last?: { totalTokens?: number };
    modelContextWindow?: number | null;
  } | undefined;
  const tokens = usage?.last?.totalTokens;
  const window = usage?.modelContextWindow;
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0 ||
      typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) return null;
  return { tokens, window, percent: 100 * tokens / window };
}

type Client = EventEmitter & Pick<CodexClient, 'request'>;

export class Runtime {
  private readonly loaded = new Set<string>();
  private readonly client: Client;
  private readonly model?: string;
  private readonly options: RuntimeOptions;
  private readonly cwd: string;
  private readonly signal: AbortSignal;
  private readonly log: (entry: object) => void;

  constructor(client: Client, cwd: string, signal: AbortSignal, log: (entry: object) => void, model?: string, options: RuntimeOptions = {}) {
    this.client = client;
    this.cwd = cwd;
    this.signal = signal;
    this.log = log;
    this.model = model;
    this.options = options;
  }

  async start(accepted?: (threadId: string) => void) {
    this.signal.throwIfAborted();
    const { thread, model } = await this.client.request<{ thread: { id: string }; model?: string }>('thread/start', {
      cwd: this.cwd, sandbox: this.options.write ? 'workspace-write' : 'read-only', approvalPolicy: 'never', ephemeral: !accepted, ...(this.model ? { model: this.model } : {}),
      ...(this.options.developerInstructions ? { developerInstructions: this.options.developerInstructions } : {}),
    });
    this.loaded.add(thread.id);
    accepted?.(thread.id);
    this.log({ method: 'thread/start', threadId: thread.id, model });
    return thread.id;
  }

  async attach(threadId: string) {
    this.signal.throwIfAborted();
    if (this.loaded.has(threadId)) return;
    await this.client.request('thread/resume', {
      threadId, cwd: this.cwd, sandbox: this.options.write ? 'workspace-write' : 'read-only', approvalPolicy: 'never', excludeTurns: true,
    });
    this.loaded.add(threadId);
    this.log({ method: 'thread/resume', threadId });
  }

  async work(threadId: string, prompt: string, hooks?: WorkHooks): Promise<WorkTurn> {
    const { turn, observation } = await this.observe(threadId, async () => {
      const { turn } = await this.client.request<{ turn: Turn }>('turn/start', {
        threadId, ...(hooks ? { clientUserMessageId: hooks.requestId } : {}),
        ...(this.options.outputSchema ? { outputSchema: this.options.outputSchema } : {}),
        ...(this.options.write ? { sandboxPolicy: {
          type: 'workspaceWrite', writableRoots: [this.cwd], networkAccess: false,
          excludeSlashTmp: true, excludeTmpdirEnvVar: true,
        } } : {}), input: [{ type: 'text', text: prompt, text_elements: [] }],
      });
      hooks?.accepted(turn.id);
      this.log({ method: 'turn/start', threadId, turnId: turn.id });
      return turn.id;
    }, event => {
      if (event.method === 'thread/tokenUsage/updated') hooks?.usage(readUsage(event));
    });
    return { id: turn.id, answer: [...observation.answers.values()].join('\n'), usage: observation.usage,
      ...(observation.finalAnswer !== undefined ? { finalAnswer: observation.finalAnswer } : {}) };
  }

  async compact(threadId: string, accepted?: (turnId: string) => void) {
    const { turn } = await this.observe(threadId, async () => {
      await this.client.request('thread/compact/start', { threadId });
      this.log({ method: 'context/compactionAccepted', threadId });
    }, event => {
      const item = event.params?.item as TurnItem | undefined;
      const turnId = event.params?.turnId;
      if (event.method === 'item/started' && item?.type === 'contextCompaction' && typeof turnId === 'string') {
        accepted?.(turnId);
      }
    });
    return turn.id;
  }

  async recoverTurn(threadId: string, locator: { remoteId: string | null; requestId?: string }) {
    let cursor: string | null = null;
    const cursors = new Set<string>();
    do {
      const page: { data: Turn[]; nextCursor: string | null } = await this.client.request('thread/turns/list', {
        threadId, cursor, itemsView: 'full',
      });
      const turn = page.data.find(value => locator.remoteId
        ? value.id === locator.remoteId : value.clientTurnId === locator.requestId);
      if (turn) return turn;
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('App Server returned a repeated turn history cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return undefined;
  }

  private async observe(threadId: string, request: () => Promise<string | void>,
    onEvent?: (event: RuntimeEvent) => void) {
    this.signal.throwIfAborted();
    const timeLimit = AbortSignal.timeout(10 * 60_000);
    const deadline = AbortSignal.any([timeLimit, this.signal]);
    const turns = new Map<string, Observation>();
    const collect = (event: RuntimeEvent) => {
      const p = event.params;
      if (!p || p.threadId !== threadId) return;
      const turn = p.turn as Turn | undefined;
      const id = typeof p.turnId === 'string' ? p.turnId : turn?.id;
      if (!id) return;
      onEvent?.(event);
      const observation: Observation = turns.get(id) ?? {
        started: false, usage: null, compactionStarted: new Set<string>(),
        compactionCompleted: new Set<string>(), answers: new Map<string, string>(),
      };
      turns.set(id, observation);
      const item = p.item as TurnItem | undefined;
      switch (event.method) {
        case 'turn/started': observation.started = true; break;
        case 'turn/completed': observation.completion = turn; break;
        case 'thread/tokenUsage/updated': observation.usage = readUsage(event); break;
        case 'item/started':
          if (item?.type === 'contextCompaction') observation.compactionStarted.add(item.id);
          break;
        case 'item/completed':
          if (item?.type === 'contextCompaction') observation.compactionCompleted.add(item.id);
          if (item?.type === 'agentMessage' && typeof item.text === 'string') {
            observation.answers.set(item.id, item.text);
            if (item.phase === 'final_answer') observation.finalAnswer = item.text;
          }
          break;
      }
    };
    this.client.on('event', collect);
    try {
      const requestedTurn = await request();
      for (;;) {
        deadline.throwIfAborted();
        const observation = requestedTurn
          ? turns.get(requestedTurn)
          : [...turns.values()].find(value => value.started && value.compactionStarted.size > 0)
            ?? [...turns.values()].find(value => value.started && value.completion?.status === 'failed');
        const turn = observation?.completion;
        if (turn && observation) {
          if (turn.status !== 'completed') {
            throw new Error(`Turn ${turn.status}: ${turn.error?.message ?? 'no error details'}`);
          }
          if (!requestedTurn && ![...observation.compactionStarted]
            .some(id => observation.compactionCompleted.has(id))) {
            throw new Error('Compaction turn ended without a matching completed compaction item');
          }
          return { turn, observation };
        }
        await once(this.client, 'event', { signal: deadline });
      }
    } catch (error) {
      if (timeLimit.aborted && !this.signal.aborted) {
        throw new Error('App Server did not complete the turn within 10 minutes. The run requires recovery from saved history.', { cause: error });
      }
      throw error;
    } finally {
      this.client.off('event', collect);
    }
  }
}
