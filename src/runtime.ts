import { once, type EventEmitter } from 'node:events';
import type { CodexClient, RuntimeEvent } from './codex.ts';

export type Usage = { tokens: number; window: number; percent: number };
export type WorkTurn = { id: string; answer: string; usage: Usage | null };
type TurnItem = { id: string; type: string; text?: string };
type Turn = { id: string; status: string; error?: { message: string } };
type Observation = {
  started: boolean;
  completion?: Turn;
  usage: Usage | null;
  compactionStarted: Set<string>;
  compactionCompleted: Set<string>;
  answers: Map<string, string>;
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
  private readonly client: Client;
  private readonly cwd: string;
  private readonly signal: AbortSignal;
  private readonly log: (entry: object) => void;

  constructor(client: Client, cwd: string, signal: AbortSignal, log: (entry: object) => void) {
    this.client = client;
    this.cwd = cwd;
    this.signal = signal;
    this.log = log;
  }

  async start() {
    this.signal.throwIfAborted();
    const { thread } = await this.client.request<{ thread: { id: string } }>('thread/start', {
      cwd: this.cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
    });
    this.log({ method: 'thread/start', threadId: thread.id });
    return thread.id;
  }

  async work(threadId: string, prompt: string): Promise<WorkTurn> {
    const { turn, observation } = await this.observe(threadId, async () => {
      const { turn } = await this.client.request<{ turn: Turn }>('turn/start', {
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      });
      this.log({ method: 'turn/start', threadId, turnId: turn.id });
      return turn.id;
    });
    return { id: turn.id, answer: [...observation.answers.values()].join('\n'), usage: observation.usage };
  }

  async compact(threadId: string) {
    const { turn } = await this.observe(threadId, async () => {
      await this.client.request('thread/compact/start', { threadId });
      this.log({ method: 'context/compactionAccepted', threadId });
    });
    return turn.id;
  }

  private async observe(threadId: string, request: () => Promise<string | void>) {
    this.signal.throwIfAborted();
    const deadline = AbortSignal.any([AbortSignal.timeout(120_000), this.signal]);
    const turns = new Map<string, Observation>();
    const collect = (event: RuntimeEvent) => {
      const p = event.params;
      if (!p || p.threadId !== threadId) return;
      const turn = p.turn as Turn | undefined;
      const id = typeof p.turnId === 'string' ? p.turnId : turn?.id;
      if (!id) return;
      const observation = turns.get(id) ?? {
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
    } finally {
      this.client.off('event', collect);
    }
  }
}
