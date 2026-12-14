import { reportChecks, savePmReport } from './pm-report.ts';
import { ContextManager } from './context.ts';
import type { Runtime, Usage, WorkTurn } from './runtime.ts';
import type { Operation, Run, Store } from './store.ts';

class PauseRequested extends Error {}

type Agent = Pick<Runtime, 'start' | 'attach' | 'work' | 'compact' | 'recoverTurn'>;

export class Journal {
  private position = 0;
  private readonly store: Store;
  private readonly runId: string;
  private readonly agent: Agent;
  private readonly shouldPause: () => boolean;

  constructor(store: Store, runId: string, agent: Agent, shouldPause = () => false) {
    this.store = store;
    this.runId = runId;
    this.agent = agent;
    this.shouldPause = shouldPause;
  }

  private async execute<T>(kind: Operation['kind'], args: string[],
    dispatch: (id: string, accept: (remoteId: string) => void) => Promise<T>,
    recover: (op: Operation) => Promise<T>, prepare?: () => Promise<void>) {
    const position = ++this.position;
    const input = JSON.stringify(args);
    const previous = this.store.operation(this.runId, position);
    if (previous && (previous.kind !== kind || previous.input !== input)) {
      throw new Error(`Saved operation ${position} differs from this workflow version`);
    }
    if (previous && previous.result !== null) return JSON.parse(previous.result) as T;
    if (this.shouldPause()) throw new PauseRequested();
    if (!previous) await prepare?.();
    if (this.shouldPause()) throw new PauseRequested();
    const id = previous?.id ?? this.store.begin(this.runId, position, kind, input);
    const accept = (remoteId: string) => this.store.accept(this.runId, id, remoteId);
    const result = previous ? await recover(previous) : await dispatch(id, accept);
    this.store.complete(this.runId, id, result);
    return result;
  }

  start() {
    return this.execute('start', [], (_id, accept) => this.agent.start(accept), async op => {
      if (!op.remoteId) throw new Error('Thread creation result is unknown. Review before starting another thread.');
      return op.remoteId;
    });
  }

  work(threadId: string, prompt: string): Promise<WorkTurn> {
    return this.execute('work', [threadId, prompt], (id, accepted) => this.agent.work(threadId, prompt, {
      requestId: id, accepted, usage: value => this.store.observeUsage(id, value),
    }), async op => {
      const turn = await this.agent.recoverTurn(threadId, { remoteId: op.remoteId, requestId: op.id });
      if (turn?.status !== 'completed' || !Array.isArray(turn.items)) {
        throw new Error(`Work turn requires review (status: ${turn?.status ?? 'unknown'})`);
      }
      this.store.accept(this.runId, op.id, turn.id);
      return {
        id: turn.id, usage: op.usage === null ? null : JSON.parse(op.usage) as Usage | null,
        answer: turn.items.filter(item => item.type === 'agentMessage').map(item => item.text ?? '').join('\n'),
        finalAnswer: turn.items.findLast(item => item.type === 'agentMessage' && item.phase === 'final_answer')?.text,
      };
    }, () => this.agent.attach(threadId));
  }

  compact(threadId: string) {
    return this.execute('compact', [threadId], (_id, accept) => this.agent.compact(threadId, accept), async op => {
      if (!op.remoteId) throw new Error('Compaction result is unknown. Review before requesting another compaction.');
      const turn = await this.agent.recoverTurn(threadId, { remoteId: op.remoteId });
      if (turn?.status !== 'completed' || !turn.items?.some(item => item.type === 'contextCompaction')) {
        throw new Error(`Compaction turn requires review (status: ${turn?.status ?? 'unknown'})`);
      }
      return turn.id;
    }, () => this.agent.attach(threadId));
  }
}

export async function executeRun(store: Store, run: Run, agent: Agent, log: (entry: object) => void,
  shouldPause = () => false) {
  if (run.status === 'completed') return;
  if (run.status === 'awaiting_approval' || run.status === 'rejected') {
    throw new Error('The task is not approved for execution');
  }
  try {
    store.setStatus(run.id, 'running');
    const journal = new Journal(store, run.id, agent, shouldPause);
    const threadId = await journal.start();
    const prompts = [...run.prompts];
    if (run.brief?.goal || run.brief?.instructions) {
      prompts[0] = `Project goal: ${run.brief.goal}\nShared instructions: ${run.brief.instructions}\nTask: ${prompts[0]}`;
    }
    const manager = new ContextManager(journal, threadId, prompts[0], run.settings, async handoff => {
      if (store.saveHandoff(run.id, handoff)) {
        log({ method: 'context/handoffSaved', runId: run.id, state: handoff.state });
      }
    }, log);
    let reportAnswer = '';
    for (const [index, prompt] of prompts.entries()) {
      const current = manager.currentThread();
      const turn = await journal.work(current, prompt);
      reportAnswer = turn.finalAnswer ?? turn.answer;
      await manager.checkpoint(current, prompt, turn, prompts.slice(index + 1));
    }
    if (shouldPause()) {
      store.setStatus(run.id, 'paused');
      return;
    }
    if (run.savePmReport) {
      const checks = reportChecks(run, reportAnswer);
      const path = await savePmReport(run.cwd, run.id, reportAnswer);
      store.completeReport(run.id, path, checks, run.reviewReport === true && checks.every(check => check.passed));
    } else {
      store.setStatus(run.id, 'completed');
    }
  } catch (error) {
    if (error instanceof PauseRequested) {
      store.setStatus(run.id, 'paused');
      return;
    }
    store.setStatus(run.id, 'needs_review', error instanceof Error ? error.message : String(error));
    throw error;
  }
}
