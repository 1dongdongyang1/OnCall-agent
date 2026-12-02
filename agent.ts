import { randomUUID } from 'node:crypto';
import { mkdir, readdir, lstat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import type { Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import {
  AssistantEntry, createRegistry, defineExtension, defineTool, Harness, ToolResultEntry,
  type ConversationId, type SubmissionId,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj } from '@earendil-works/pi-schema';

type Alert = { id: string; kind: 'disk.high'; usedPercent: number };
type InboxRow = {
  payload: string;
  status: 'pending' | 'done' | 'failed';
  conversation: ConversationId | null;
  submission: SubmissionId | null;
  report: string | null;
  error: string | null;
};

const data = resolve(process.env.ONCALL_DATA_DIR ?? '.data/demo');
const port = Number(process.env.PORT ?? 8787);
const modelId = process.env.ANTHROPIC_MODEL;
if (!modelId || !(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)) {
  throw new Error('Set ANTHROPIC_MODEL and ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY.');
}
const baseUrl = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, '');
const boot = randomUUID();
function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), pid: process.pid, boot, event, ...fields }));
}

// Enabled only by the verifier. It kills the child externally while the operation is held here.
async function waitForVerifier(point: string) {
  await new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`Verifier did not kill the process at ${point}`)), 30_000);
  });
}

async function crashWindow(point: string, fields: Record<string, unknown>) {
  if (process.env.ONCALL_HOLD_AT !== point) return;
  log('crash_window', { point, ...fields });
  await waitForVerifier(point);
}

const fixture = join(data, 'fixture');
await mkdir(fixture, { recursive: true });
for (const [name, bytes] of [['application.log', 900 * 1024], ['index.bin', 60 * 1024]] as const) {
  try {
    await writeFile(join(fixture, name), Buffer.alloc(bytes, 65), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

const quotaBytes = 1024 * 1024;
const inspectDisk = defineTool({
  name: 'inspect_test_disk',
  description: 'Read the fixed local demo fixture and return its actual file sizes and usage against a simulated quota. No inputs.',
  parameters: obj({}),
  replay: 'safe',
  async execute(_args, api) {
    const attempt = randomUUID();
    const task = api.taskId;
    log('tool_start', { task, attempt });
    const files = await Promise.all((await readdir(fixture)).sort().map(async (name) => {
      const stat = await lstat(join(fixture, name));
      if (!stat.isFile()) throw new Error('Demo fixture must contain only regular files.');
      return { name, bytes: stat.size };
    }));
    const usedBytes = files.reduce((total, file) => total + file.bytes, 0);
    const measurement = { attempt, quotaBytes, usedBytes, usedPercent: usedBytes / quotaBytes * 100, files };
    log('tool_read', { task, ...measurement });
    await crashWindow('tool-before-commit', { task, attempt });
    return { output: [{ type: 'text', text: JSON.stringify(measurement) }] };
  },
});

const registry = createRegistry();
registry.install(defineExtension({ name: 'oncall-disk', tools: [inspectDisk] }));

let request = 0;
const observedFetch: typeof fetch = async (input, init) => {
  // The admission test isolates the host mapping gap from network timing.
  if (process.env.ONCALL_HOLD_AT === 'submission-before-link') await waitForVerifier('submission-before-link');
  const id = ++request;
  const payload = JSON.parse(String(init?.body)) as {
    messages: { content: { type: string; tool_use_id?: string }[] }[];
  };
  const toolResults = payload.messages.at(-1)?.content.filter((block) => block.type === 'tool_result')
    .map((block) => block.tool_use_id) ?? [];
  log('model_request', { request: id, toolResults });
  const response = await fetch(input, init);
  log('model_headers', { request: id, status: response.status, toolResults });
  if (response.ok && toolResults.length) {
    await crashWindow('model-after-headers', { request: id, toolResults });
  }
  return response;
};

const provider = anthropicProvider();
const catalogModel = provider.getModels().find(({ id }) => id === modelId);
const model: Model<'anthropic-messages'> = {
  id: modelId, name: modelId, provider: provider.id, api: 'anthropic-messages', input: ['text'],
  reasoning: false, contextWindow: 32_768, maxTokens: 2048,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...catalogModel, baseUrl,
};
const models = createModels();
const observedProvider: typeof provider = {
  ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model],
  streamSimple: (selected, transcript, options) => provider.streamSimple(selected, transcript, {
    ...options, fetch: observedFetch, maxTokens: Math.min(options?.maxTokens ?? 2048, 2048),
  }),
};
models.setProvider(observedProvider);

const inbox = new DatabaseSync(join(data, 'inbox.sqlite'));
inbox.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    conversation INTEGER, submission INTEGER, report TEXT, error TEXT
  );
`);
const insert = inbox.prepare('INSERT OR IGNORE INTO alerts (id, payload) VALUES (?, ?)');
const lookup = inbox.prepare('SELECT * FROM alerts WHERE id = ?');
const next = inbox.prepare("SELECT * FROM alerts WHERE status = 'pending' ORDER BY rowid LIMIT 1");
const rememberConversation = inbox.prepare('UPDATE alerts SET conversation = ? WHERE id = ?');
const rememberSubmission = inbox.prepare('UPDATE alerts SET submission = ? WHERE id = ?');
const settle = inbox.prepare('UPDATE alerts SET status = ?, report = ?, error = ? WHERE id = ?');

const harness = await Harness.open(await openNodeSqliteStorage(join(data, 'pi.sqlite')), {
  models, registry, settings: { retry: { maxRetries: 2 } },
}, context);
harness.resume();

const instructions = [
  '你是本地磁盘告警诊断助手。第一轮必须调用 inspect_test_disk 一次，得到结果后直接写简短中文诊断报告。',
  '报告引用文件名、字节数、总使用率和模拟配额，指出最大贡献项，区分告警上报值和实测值。',
  '使用率是对测试配额的使用率。根因只推断到数据支持的程度，说明缺失证据。不要执行或声称执行任何修复。',
].join('\n');

async function diagnose(row: InboxRow) {
  const alert = JSON.parse(row.payload) as Alert;
  const conversation = row.conversation
    ? await harness.conversation(row.conversation, context)
    : await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: {
      model: { provider: provider.id, modelId: model.id }, instructions, tools: [inspectDisk], maxTurns: 3,
    } }, context);
  if (!conversation) throw new Error('Saved conversation is missing');
  if (!row.conversation) rememberConversation.run(conversation.id, alert.id);

  const submission = row.submission
    ? await harness.submission(row.submission, context)
    : await conversation.submit({
      type: 'input', requestId: alert.id,
      content: `收到模拟监控磁盘容量告警 ${alert.id}，上报使用率 ${alert.usedPercent}%。请诊断固定的本地测试环境。`,
    }, context);
  if (!submission) throw new Error('Saved submission is missing');
  if (!row.submission) {
    await crashWindow('submission-before-link', { alert: alert.id, conversation: conversation.id, submission: submission.id });
    rememberSubmission.run(submission.id, alert.id);
  }
  log(row.submission ? 'submission_reopened' : 'submission_admitted', {
    alert: alert.id, conversation: conversation.id, submission: submission.id,
  });

  const result = await submission.wait(context);
  if (result.status !== 'done' || result.type !== 'input') {
    const reason = 'reason' in result ? String(result.reason) : result.status;
    log('diagnosis_failed', { alert: alert.id, reason });
    settle.run('failed', null, reason, alert.id);
    return;
  }
  const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, result.answer), context);
  const message = answer?.model?.[0];
  const report = message?.role === 'assistant'
    ? message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim()
    : '';
  const transcript = await conversation.entries({ order: 'ascending' }, 100, undefined, context);
  const toolMessages = transcript.items.filter((entry) => ToolResultEntry.is(entry)).flatMap((entry) =>
    entry.model ?? []).filter((part) => part.role === 'toolResult')
    .filter((part) => part.toolName === inspectDisk.name && !part.isError);
  if (!report || !toolMessages.length) {
    settle.run('failed', null, 'Missing model report or successful diagnostic tool result', alert.id);
    log('diagnosis_failed', { alert: alert.id, reason: 'missing_report_or_tool_result' });
    return;
  }
  settle.run('done', report, null, alert.id);
  log('report_published', { alert: alert.id, conversation: conversation.id, submission: submission.id,
    toolCalls: toolMessages.map(({ toolCallId }) => toolCallId), answer: result.answer });
}

function redact(message: string) {
  for (const secret of [process.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_API_KEY, baseUrl]) {
    if (secret) message = message.replaceAll(secret, '[redacted]');
  }
  return message.slice(0, 600);
}

let working = false;
async function drain() {
  if (working) return;
  working = true;
  try {
    let row: InboxRow | undefined;
    while ((row = next.get() as InboxRow | undefined)) await diagnose(row);
  } catch (error) {
    // Keep pending rows intact for an operator restart after a storage/runtime failure.
    log('worker_failure', { message: redact(String(error)) });
    process.exit(1);
  } finally {
    working = false;
  }
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

const validId = /^[a-zA-Z0-9_-]{1,80}$/;
async function readAlert(request: IncomingMessage): Promise<Alert | undefined> {
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) return;
  }
  const alert: Partial<Alert> | null = JSON.parse(body);
  if (alert && typeof alert.id === 'string' && validId.test(alert.id) && alert.kind === 'disk.high'
      && typeof alert.usedPercent === 'number' && alert.usedPercent >= 85 && alert.usedPercent <= 100) {
    return { id: alert.id, kind: alert.kind, usedPercent: alert.usedPercent };
  }
}

const server = createServer(async (request, response) => {
  const url = request.url ?? '';
  try {
    if (request.method === 'GET' && url === '/health') return json(response, 200, { boot, model: model.id });
    if (request.method === 'GET' && url.startsWith('/alerts/')) {
      const id = url.slice('/alerts/'.length);
      const row = lookup.get(id) as InboxRow | undefined;
      return row ? json(response, 200, { ...row, payload: JSON.parse(row.payload) }) : json(response, 404, {});
    }
    if (request.method === 'POST' && url === '/webhook/alerts') {
      const alert = await readAlert(request).catch(() => undefined);
      if (!alert) return json(response, 400, { error: 'Expected disk.high, an ID and usedPercent in [85,100]' });
      const payload = JSON.stringify(alert);
      const inserted = insert.run(alert.id, payload).changes === 1;
      if (!inserted && lookup.get(alert.id)?.payload !== payload) return json(response, 409, { error: 'ID already used' });
      log(inserted ? 'alert_persisted' : 'alert_duplicate', { alert: alert.id });
      json(response, inserted ? 202 : 200, { id: alert.id, duplicate: !inserted });
      if (inserted) void drain();
      return;
    }
    json(response, 404, {});
  } catch (error) {
    log('http_failure', { message: redact(String(error)) });
    json(response, 500, { error: 'Internal error' });
  }
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  log('ready', { port: typeof address === 'object' ? address?.port : port, model: model.id });
  void drain();
});
