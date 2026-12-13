import { realpath } from 'node:fs/promises';
import { taskRoleOptions } from './task-roles.ts';
import { withRuntime } from './session.ts';
import { contextSettings } from './context.ts';
import { executeRun } from './journal.ts';
import { Store, lockRunner } from './store.ts';

const log = (entry: object) => console.log(JSON.stringify(entry));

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
    }, log);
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
      if (saved.workflowId) throw new Error('Resume this stage through its workflow.');
      if (saved.status === 'awaiting_approval' || saved.status === 'rejected') {
        throw new Error('This run requires an approval decision in the dashboard.');
      }
      if (saved.status !== 'completed') {
        await withRuntime(saved.cwd, true, runtime => executeRun(db, saved, runtime, log), log, saved.model, undefined, taskRoleOptions(saved.role));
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
