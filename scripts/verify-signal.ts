import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineExtension, defineSignal, defineTask, Harness, type TaskId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj, str } from '@earendil-works/pi-schema';

const Feedback = defineSignal({ name: 'spike.feedback', version: 1, schema: obj({ text: str() }) });
const ReceiveFeedback = defineTask<string, { phase: 'wait' } | { phase: 'finish'; eventId: string }, string>({
  name: 'spike.receive-feedback', version: 1, initial: () => ({ phase: 'wait' }),
  phases: {
    wait: (task, runtime, ctx) => runtime.commit(() => ({
      status: 'sleeping', checkpoint: { phase: 'finish', eventId: task.input }, signals: [Feedback.key('reply')],
    }), ctx),
    async finish(task, runtime, ctx) {
      assert.equal(task.state.wake?.reason, 'signal');
      const received = await runtime.readSignal(Feedback, 'reply', ctx);
      assert.equal(received?.kind, 'value');
      const result = `${task.state.checkpoint.eventId}: ${received.value.text}`;
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result } }), ctx);
    },
  },
  abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
});

async function open(db: string) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'feedback-spike', tasks: [ReceiveFeedback] }));
  return Harness.open(await openNodeSqliteStorage(db), { models: createModels(), registry }, context);
}

async function parkedWake(harness: Harness, id: TaskId<string>) {
  harness.resume();
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = (await harness.getTask(id, context))?.state;
    const wake = harness.wake();
    if (state?.status === 'sleeping' && !wake.active) {
      assert.equal(wake.at, undefined);
      return { state, wake };
    }
    await delay(20);
  }
  throw new Error('Task did not become idle while parked');
}

const [mode, db, taskId] = process.argv.slice(2);
if (mode === 'park') {
  const harness = await open(db);
  const root = await harness.root(context);
  const id = await root.commit((tx) => tx.createTask(ReceiveFeedback, 'disk-high-1', { ownership: { kind: 'conversation' } }), context);
  console.log(JSON.stringify({ event: 'parked', pid: process.pid, id, ...await parkedWake(harness, id) }));
  process.stdin.resume(); // Parent keeps the pipe open until it force-stops this process.
} else if (mode === 'signal') {
  const harness = await open(db);
  try {
    const id = Number(taskId) as TaskId<string>;
    const { state, wake } = await parkedWake(harness, id);
    assert.deepEqual(state.checkpoint, { phase: 'finish', eventId: 'disk-high-1' });
    console.log(JSON.stringify({ event: 'reopened', pid: process.pid, id, state, wake }));
    const result = await harness.signal(id, Feedback, 'reply', { text: 'acknowledged' }, context);
    assert.equal(result, 'delivered');
    const outcome = (await harness.waitForTask(id, context)).state.outcome;
    assert.deepEqual(outcome, { status: 'completed', result: 'disk-high-1: acknowledged' });
    const afterCompletion = await harness.signal(id, Feedback, 'reply', { text: 'retry' }, context);
    assert.equal(afterCompletion, 'closed');
    console.log(JSON.stringify({ event: 'completed', id, signal: result, outcome, afterCompletion }));
  } finally {
    await harness.close(context);
  }
} else {
  const parent = resolve('.data');
  await mkdir(parent, { recursive: true });
  const db = join(await mkdtemp(join(parent, 'signal-')), 'pi.sqlite');
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [script, 'park', db], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout! });
  const deadline = AbortSignal.timeout(10_000);
  let line: string;
  try {
    [line] = await Promise.race([
      once(lines, 'line', { signal: deadline }),
      exit.then(() => { throw new Error('Process exited before task parked'); }),
    ]);
  } finally {
    child.kill('SIGKILL');
  }
  const [, signal] = await exit;
  assert.equal(signal, 'SIGKILL');
  const parked = JSON.parse(line) as { id: number; pid: number; event: string };
  assert.equal(parked.event, 'parked');
  console.log(line);
  console.log(JSON.stringify({ event: 'force_stopped', pid: parked.pid, signal }));
  const { stdout } = await promisify(execFile)(process.execPath, [script, 'signal', db, String(parked.id)], {
    timeout: 10_000, windowsHide: true,
  });
  assert.notEqual(JSON.parse(stdout.split('\n')[0]).pid, parked.pid);
  process.stdout.write(stdout);
  console.log('PASS signal-restart');
}
