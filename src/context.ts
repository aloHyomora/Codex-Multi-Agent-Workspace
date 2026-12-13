import type { WorkTurn } from './runtime.ts';

export type ContextSettings = { threshold: number; maxCompactions: number };

export function contextSettings(threshold = '40', maxCompactions = '5'): ContextSettings {
  const percent = Number(threshold);
  const limit = Number(maxCompactions);
  if (!threshold.trim() || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
    throw new Error('Context threshold must be greater than 0 and at most 100');
  }
  if (!maxCompactions.trim() || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('Context compaction limit must be a non-negative integer');
  }
  return { threshold: percent, maxCompactions: limit };
}

type Runtime = {
  compact(threadId: string): Promise<string>;
  start(): Promise<string>;
  work(threadId: string, prompt: string): Promise<WorkTurn>;
};

export type Step = { threadId: string; prompt: string; turn: WorkTurn; kind: 'work' | 'resume' };

export type Handoff = {
  previousThreadId: string;
  previousTurnId: string;
  previousCompactions: number;
  nextThreadId?: string;
  resumedTurnId?: string;
  state: 'prepared' | 'thread-created' | 'resumed';
  goal: string;
  steps: Step[];
  pendingPrompts: string[];
};

export class ContextManager {
  private compacted = 0;
  private readonly processed = new Set<string>();
  private readonly steps: Step[] = [];
  private inFlight = false;
  private failed = false;

  private readonly runtime: Runtime;
  private threadId: string;
  private readonly goal: string;
  private readonly settings: ContextSettings;
  private readonly save: (handoff: Handoff) => Promise<void>;
  private readonly log: (entry: object) => void;

  constructor(runtime: Runtime, threadId: string, goal: string, settings: ContextSettings,
    save: (handoff: Handoff) => Promise<void>, log: (entry: object) => void) {
    this.runtime = runtime;
    this.threadId = threadId;
    this.goal = goal;
    this.settings = settings;
    this.save = save;
    this.log = log;
  }

  async checkpoint(threadId: string, prompt: string, turn: WorkTurn, pendingPrompts: string[]) {
    if (this.failed) throw new Error('Context maintenance stopped after an unresolved operation');
    if (threadId !== this.threadId || this.processed.has(turn.id)) return;
    if (this.inFlight) throw new Error('Another context operation is in progress');
    this.processed.add(turn.id);
    this.steps.push({ threadId, prompt, turn, kind: 'work' });
    this.log({ method: 'context/usage', threadId, turnId: turn.id, usage: turn.usage, compactions: this.compacted });
    if (!turn.usage || turn.usage.percent < this.settings.threshold) return;

    this.inFlight = true;
    try {
      if (this.compacted < this.settings.maxCompactions) {
        const compactionTurnId = await this.runtime.compact(threadId);
        this.log({
          method: 'context/compactionCompleted', threadId, turnId: compactionTurnId,
          compactions: ++this.compacted,
        });
      } else {
        await this.rollover(threadId, turn, pendingPrompts);
      }
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.inFlight = false;
    }
  }

  currentThread() {
    return this.threadId;
  }

  private async rollover(threadId: string, turn: WorkTurn, pendingPrompts: string[]) {
    const handoff: Handoff = {
      previousThreadId: threadId, previousTurnId: turn.id, previousCompactions: this.compacted,
      state: 'prepared', goal: this.goal, steps: [...this.steps], pendingPrompts: [...pendingPrompts],
    };
    await this.save(handoff);
    const nextThreadId = await this.runtime.start();
    await this.save({ ...handoff, state: 'thread-created', nextThreadId });
    const recent = this.steps.slice(-8).map(step => ({
      request: step.kind === 'work' ? step.prompt.slice(-8000) : 'Earlier session handoff',
      result: step.turn.answer.slice(-8000),
    }));
    const resumePrompt = [
      'Resume the existing task using the following checkpoint. Continue any unfinished work.',
      'Preserve completed decisions and avoid repeating completed actions. If the task is already complete, report its verified state.',
      'Additional operator requests will be sent separately. Do not execute them in advance.',
      JSON.stringify({ goal: this.goal, recent }),
    ].join('\n');
    const resumed = await this.runtime.work(nextThreadId, resumePrompt);
    const resumeStep: Step = { threadId: nextThreadId, prompt: 'Resume from saved checkpoint', turn: resumed, kind: 'resume' };
    await this.save({
      ...handoff, state: 'resumed', nextThreadId, resumedTurnId: resumed.id,
      steps: [...handoff.steps, resumeStep],
    });
    this.steps.push(resumeStep);
    this.threadId = nextThreadId;
    this.compacted = 0;
    this.log({ method: 'context/rotationCompleted', previousThreadId: threadId, threadId: nextThreadId, turnId: resumed.id });
    this.log({ method: 'context/usage', threadId: nextThreadId, turnId: resumed.id, usage: resumed.usage, compactions: 0 });
  }
}
