import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { sendAlert } from './alert.ts';

type AgentEvent = {
  event: string; port?: number; pid?: number; status?: number; boot?: string; task?: number;
  attempt?: string; submission?: number; conversation?: number; point?: string;
  toolResults?: string[]; toolCalls?: string[];
};
type Status = {
  status: 'pending' | 'done' | 'failed'; conversation: ConversationId;
  submission: number | null; report: string | null; error: string | null;
};
const scenarios = ['normal', 'tool-before-commit', 'model-after-headers', 'submission-before-link'] as const;
type Scenario = typeof scenarios[number];
const baseDir = resolve('.data');
await mkdir(baseDir, { recursive: true });
const directory = await mkdtemp(join(baseDir, 'verify-'));
const trace = join(directory, 'trace.jsonl');
console.log(`Evidence directory: ${directory}`);

function record(scenario: string, event: string, fields: Record<string, unknown> = {}) {
  appendFileSync(trace, JSON.stringify({ at: new Date().toISOString(), scenario, event, ...fields }) + '\n');
}

async function until<T>(description: string, read: () => T | undefined | Promise<T | undefined>, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function start(scenario: Scenario, folder: string, hold: boolean) {
  const stage = hold ? 'before' : scenario === 'normal' ? 'normal' : 'after';
  const child = spawn(process.execPath, ['agent.ts'], {
    env: { ...process.env, PORT: '0', ONCALL_DATA_DIR: folder, ONCALL_HOLD_AT: hold ? scenario : '' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const events: AgentEvent[] = [];
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const event = JSON.parse(line) as AgentEvent;
    events.push(event);
    record(scenario, 'agent', { stage, value: event });
  });
  createInterface({ input: child.stderr! }).on('line', (line) => {
    record(scenario, 'agent_stderr', { stage, value: line });
  });
  let failure: Error | undefined;
  child.on('error', (error) => { failure = error; });
  const exit = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      record(scenario, 'process_exited', { stage, pid: child.pid, code, signal });
      resolve();
    });
  });
  return {
    events,
    async event(name: string) {
      return until(name, () => {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode) throw new Error(`Agent exited before ${name}; see trace`);
        const failed = events.find((event) => event.event === 'diagnosis_failed');
        if (failed) throw new Error(`Diagnosis failed before ${name}; see trace`);
        return events.find((event) => event.event === name);
      });
    },
    async stop() {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await exit;
    },
  };
}

async function inspectStored(folder: string, id: ConversationId) {
  const harness = await Harness.open(await openNodeSqliteStorage(join(folder, 'pi.sqlite')), {
    models: createModels(), registry: createRegistry(), readOnly: true,
  }, context);
  try {
    const conversation = await harness.conversation(id, context);
    assert.ok(conversation, 'conversation must be in the original Pi SQLite');
    const page = await conversation.entries({ order: 'ascending' }, 100, undefined, context);
    return page.items.flatMap((entry) => (entry.model ?? []).map((message) => {
      if (message.role === 'toolResult') return { id: entry.id, role: message.role, call: message.toolCallId };
      if (message.role === 'assistant') return { id: entry.id, role: message.role, stop: message.stopReason };
      return { id: entry.id, role: message.role };
    }));
  } finally {
    await harness.close(context);
  }
}

async function status(base: string, id: string) {
  const response = await fetch(`${base}/alerts/${id}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return await response.json() as Status;
}

async function deliver(scenario: Scenario, base: string, id: string, used = 94) {
  const response = await sendAlert(base, id, used);
  const body = await response.json();
  record(scenario, 'webhook_response', { status: response.status, body });
  assert.equal(body.duplicate, response.status === 202 ? false : response.status === 200 ? true : undefined);
  return response.status;
}

const selected = process.argv.slice(2);
assert.ok(selected.every((value) => scenarios.some((scenario) => scenario === value)), 'Unknown scenario');
for (const scenario of scenarios.filter((name) => !selected.length || selected.includes(name))) {
  const folder = join(directory, scenario);
  const id = `disk-${scenario}`;
  let live = start(scenario, folder, scenario !== 'normal');
  let first: AgentEvent[] = [];
  let firstRow: Status | undefined;
  let checkpoint: AgentEvent | undefined;
  let stored: Awaited<ReturnType<typeof inspectStored>> = [];
  try {
    const ready = await live.event('ready');
    let base = `http://127.0.0.1:${ready.port}`;
    if (scenario === 'normal') {
      await delay(3000);
      assert.equal(live.events.filter((item) => item.event === 'model_request').length, 0);
      record(scenario, 'idle_verified', { milliseconds: 3000, modelRequests: 0, when: 'before_alert' });
      const invalid = await deliver(scenario, base, id, 70);
      assert.equal(invalid, 400);
      const duplicates = await Promise.all([deliver(scenario, base, id), deliver(scenario, base, id), deliver(scenario, base, id)]);
      assert.deepEqual(duplicates.sort(), [200, 200, 202]);
      assert.equal(await deliver(scenario, base, id, 95), 409);
    } else {
      assert.equal(await deliver(scenario, base, id), 202);
      checkpoint = await live.event('crash_window');
      assert.equal(checkpoint.point, scenario);
      firstRow = await status(base, id);
      assert.equal(firstRow.status, 'pending');
      assert.equal(firstRow.report, null);
      record(scenario, 'inbox_before_crash', { row: firstRow });
      record(scenario, 'killing_process', { pid: checkpoint.pid, point: checkpoint.point });
      await live.stop();
      first = live.events;
      stored = await inspectStored(folder, firstRow.conversation);
      record(scenario, 'sqlite_transcript_after_crash', { conversation: firstRow.conversation, messages: stored });
      assert.equal(stored.filter((entry) => entry.role === 'user').length, 1);
      assert.ok(!stored.some((entry) => entry.stop === 'stop'));
      if (scenario !== 'submission-before-link') {
        assert.equal(stored.filter((entry) => entry.stop === 'toolUse').length, 1);
        assert.deepEqual(stored.filter((entry) => entry.role === 'toolResult').map((entry) => entry.call), checkpoint.toolResults ?? []);
      }
      live = start(scenario, folder, false);
      const restarted = await live.event('ready');
      assert.notEqual(restarted.pid, ready.pid);
      assert.notEqual(restarted.boot, ready.boot);
      base = `http://127.0.0.1:${restarted.port}`;
    }

    const published = await live.event('report_published');
    const row = await status(base, id);
    assert.equal(row.status, 'done');
    assert.match(row.report ?? '', /application\.log/);
    assert.match(row.report ?? '', /93\.75/);
    assert.ok(row.report);
    assert.equal(row.submission, published.submission);
    await writeFile(join(directory, `${scenario}.md`), row.report + '\n');

    const requests = live.events.filter((item) => item.event === 'model_request');
    const reads = live.events.filter((item) => item.event === 'tool_read');
    assert.ok(live.events.filter((item) => item.event === 'model_headers').every((item) => item.status === 200));
    assert.equal(published.toolCalls?.length, 1);
    if (firstRow) assert.equal(row.conversation, firstRow.conversation);
    if (scenario === 'normal' || scenario === 'submission-before-link') {
      assert.equal(requests.length, 2);
      assert.equal(reads.length, 1);
      assert.deepEqual(requests.map((item) => item.toolResults), [[], published.toolCalls]);
      if (scenario === 'submission-before-link') {
        assert.equal(firstRow?.submission, null);
        assert.equal(row.submission, checkpoint?.submission);
        assert.equal(first.filter((item) => item.event === 'model_request').length, 0);
        assert.equal(first.filter((item) => item.event === 'tool_read').length, 0);
      }
    } else {
      const reopened = await live.event('submission_reopened');
      assert.equal(reopened.submission, firstRow?.submission);
      assert.equal(row.submission, firstRow?.submission);
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].toolResults, published.toolCalls);
      assert.equal(first.filter((item) => item.event === 'model_request').length, scenario === 'tool-before-commit' ? 1 : 2);
      const firstReads = first.filter((item) => item.event === 'tool_read');
      assert.equal(firstReads.length, 1);
      if (scenario === 'tool-before-commit') {
        assert.equal(reads.length, 1);
        assert.equal(reads[0].task, firstReads[0].task);
        assert.notEqual(reads[0].attempt, firstReads[0].attempt);
      } else {
        assert.equal(reads.length, 0);
        assert.equal(first.find((item) => item.event === 'model_headers' && item.toolResults?.length)?.status, 200);
        assert.deepEqual(checkpoint?.toolResults, requests[0].toolResults);
      }
    }

    // For every restart case, the report must already exist before we retry delivery.
    assert.equal(await deliver(scenario, base, id), 200);
    await delay(scenario === 'normal' ? 3000 : 400);
    assert.equal(live.events.filter((item) => item.event === 'model_request').length, requests.length);
    assert.equal(live.events.filter((item) => item.event === 'report_published').length, 1);
    assert.deepEqual(await status(base, id), row);
    if (scenario === 'normal') record(scenario, 'idle_verified', { milliseconds: 3000, modelRequests: 0, when: 'after_report' });
    await live.stop();
    const final = await inspectStored(folder, row.conversation);
    assert.equal(final.filter((entry) => entry.role === 'user').length, 1);
    assert.equal(final.filter((entry) => entry.role === 'toolResult').length, 1);
    assert.equal(final.filter((entry) => entry.stop === 'stop').length, 1);
    assert.deepEqual(final.slice(0, stored.length), stored);
    record(scenario, 'PASS', {
      modelRequestsBefore: first.filter((item) => item.event === 'model_request').length,
      modelRequestsAfter: requests.length,
      toolReadsBefore: first.filter((item) => item.event === 'tool_read').length,
      toolReadsAfter: reads.length, conversation: row.conversation, submission: row.submission, transcript: final,
    });
    console.log(`PASS ${scenario}`);
  } finally {
    await live.stop();
  }
}
