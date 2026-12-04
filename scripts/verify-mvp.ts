import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
import type { AssessmentPayload, Incident, KnowledgeRecord, ToolTrace, Turn } from '../src/db/types.ts';

type Receipt = { ok: boolean; incidentId: string; alertId: string; duplicate?: boolean; ignored?: boolean };
type Detail = { incident: Incident; turns: Turn[]; events: { disposition: string }[] };
type Log = { event?: string; port?: number; point?: string; incidentId?: string; model?: string; callId?: string;
  conversationId?: number; requestId?: string; submissionId?: number };
type Service = { child: ChildProcess; logs: Log[]; stderr: string[]; base: string };

await mkdir('.data', { recursive: true });
const root = await mkdtemp(join('.data', 'verify-mvp-'));
const liveDir = join(root, 'live');
const crashDir = join(root, 'crash');
// Keep the acceptance target independent of the coding agent's own provider variables.
const modelEnv = {
  ANTHROPIC_MODEL: 'codex/gpt-6-luna',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
  ANTHROPIC_API_KEY: '',
  ANTHROPIC_AUTH_TOKEN: process.env.ONCALL_VERIFY_AUTH_TOKEN ?? '',
};
const config = loadConfig(modelEnv);
console.log('Model:', config.model, 'Gateway:', config.baseUrl, 'Evidence:', root);

async function until<T>(label: string, check: () => Promise<T | undefined> | T | undefined, timeout = 120_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(120);
  }
  throw new Error('Timed out waiting for ' + label);
}

const services: Service[] = [];

async function launch(dataDir: string, holdAt = '') {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/server.ts'], {
    env: { ...process.env, ...modelEnv, PORT: '0', ONCALL_DATA_DIR: dataDir,
      ONCALL_EXECUTOR: 'sandbox', ONCALL_HOLD_AT: holdAt },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const service: Service = { child, logs: [], stderr: [], base: '' };
  services.push(service);
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  createInterface({ input: child.stdout! }).on('line', line => {
    try { service.logs.push(JSON.parse(line)); } catch { service.stderr.push(line); }
  });
  createInterface({ input: child.stderr! }).on('line', line => service.stderr.push(line));
  const ready = await until('server ready', () => {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error('Child exited: ' + service.stderr.join('\n'));
    return service.logs.find(log => log.event === 'ready');
  }, 10_000);
  assert.equal(ready.model, config.model);
  service.base = 'http://127.0.0.1:' + ready.port;
  return service;
}

async function terminate(service: Service, signal: NodeJS.Signals) {
  if (service.child.exitCode !== null || service.child.signalCode !== null || !service.child.pid) return;
  const exited = once(service.child, 'exit', { signal: AbortSignal.timeout(12_000) });
  assert(service.child.kill(signal));
  const [, received] = await exited;
  if (signal === 'SIGKILL') assert.equal(received, 'SIGKILL');
}

async function request<T>(service: Service, path: string, status: number, payload?: unknown): Promise<T> {
  const response = await fetch(service.base + path, { method: payload === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000) });
  const result = await response.json() as T;
  assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
  return result;
}

const detail = (service: Service, id: string) => request<Detail>(service, '/api/incidents/' + id, 200);
const incidentState = (service: Service, id: string, state: Incident['status']) => until(id + ' ' + state, async () => {
  const value = await detail(service, id);
  assert.notEqual(value.incident.status, 'failed', value.incident.error ?? '');
  if (state === 'diagnosed' || state === 'awaiting_handover') {
    const alternative = state === 'diagnosed' ? 'awaiting_handover' : 'diagnosed';
    assert.notEqual(value.incident.status, alternative, value.incident.latest_assessment_json ?? '');
  }
  return value.incident.status === state ? value : undefined;
});
const sandbox = (service: Service, host: string, action: string, alertId?: string) =>
  request<Receipt>(service, '/api/sandbox/scenarios/' + host + '/trigger', 202, { action, alertId });
const trace = (turn: Turn) => JSON.parse(turn.tool_trace_json) as ToolTrace[];
function verifiedTool(turn: Turn, name: string, host?: string) {
  const item = trace(turn).find(item => item.toolName === name && !item.isError &&
    (!host || (item.arguments as { host?: string } | null)?.host === host));
  assert(item, 'Missing successful ' + name + ' in ' + turn.tool_trace_json);
  return item;
}
function inputAction(service: Service, id: string, action: 'takeover' | 'followups', status: number) {
  return request(service, '/api/incidents/' + id + '/' + action, status,
    { operator: '验收值班员', message: '请再次检查 postgres 日志并说明仍缺哪些现场证据。' });
}
async function knowledge(service: Service, query = '') {
  return (await request<{ items: KnowledgeRecord[] }>(service, '/api/knowledge' + query, 200)).items;
}
function readSql<T>(dir: string, file: string, run: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(dir, file), { readOnly: true });
  try { return run(db); } finally { db.close(); }
}

const results: boolean[] = [];
async function check(number: number, label: string, run: () => Promise<void>) {
  try {
    await run();
    results[number - 1] = true;
    console.log('PASS', number, label);
  } catch (error) {
    results[number - 1] = false;
    console.error('FAIL', number, label, error instanceof Error ? error.stack : String(error));
  }
}

try {
  const live = await launch(liveDir);
  const health = await request<{ boot: string; model: string; executor: string }>(live, '/health', 200);
  assert.equal(health.model, config.model);
  assert.equal(health.executor, 'sandbox');
  const page = await fetch(live.base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html\b/);
  await page.text();

  let web01: string | undefined;
  await check(1, 'web-01 diagnosis, firing deduplication, closure and FTS', async () => {
    const alert = { alertId: 'verify-web01', status: 'firing', host: 'web-01', hostRole: 'api-gateway',
      title: 'web-01 /var/log disk high', metrics: { mount: '/var/log', usedPercent: 94 } };
    const streaming = await fetch(live.base + '/api/events', { signal: AbortSignal.timeout(10_000) });
    assert.match(streaming.headers.get('content-type') ?? '', /^text\/event-stream\b/);
    const reader = streaming.body!.pipeThrough(new TextDecoderStream()).getReader();
    const first = await (async () => {
      try {
        const created = await request<Receipt>(live, '/webhooks/alerts', 202, alert);
        let events = '';
        do {
          const chunk = await reader.read();
          assert(!chunk.done, 'SSE ended before incident.created');
          events += chunk.value;
        } while (!events.includes('event: incident.created\ndata: ' + JSON.stringify({ incidentId: created.incidentId }) + '\n\n'));
        return created;
      } finally { await reader.cancel().catch(() => undefined); }
    })();
    assert(first.ok && !first.duplicate);
    const duplicate = await request<Receipt>(live, '/webhooks/alerts', 200, alert);
    assert(duplicate.duplicate);
    assert.equal(first.incidentId, duplicate.incidentId);
    const diagnosed = await incidentState(live, first.incidentId, 'diagnosed');
    assert.equal(diagnosed.turns.length, 1);
    verifiedTool(diagnosed.turns[0], 'inspect_disk_usage', 'web-01');
    verifiedTool(diagnosed.turns[0], 'inspect_large_paths', 'web-01');
    assert.match(diagnosed.incident.latest_assessment_json ?? '', /application\.log/);
    await request(live, '/webhooks/alerts', 202, { alertId: alert.alertId, status: 'resolved' });
    const closed = await incidentState(live, first.incidentId, 'closed');
    assert(closed.incident.final_summary);
    const repeatedResolution = await request<Receipt>(live, '/webhooks/alerts', 200,
      { alertId: alert.alertId, status: 'resolved' });
    assert(repeatedResolution.duplicate);
    const records = (await knowledge(live)).filter(row => row.host === 'web-01');
    assert.equal(records.length, 1);
    assert.equal(records[0].incident_id, first.incidentId);
    assert((await knowledge(live, '?q=%2Fvar%2Flog%3Aweb-01')).some(row => row.incident_id === first.incidentId));
    web01 = first.incidentId;
  });

  await check(2, 'db-03 EACCES, takeover, same-conversation followup', async () => {
    const alert = { fingerprint: 'verify-db03', startsAt: '2026-12-04T18:00:00Z', status: 'firing',
      labels: { alertname: 'DiskHighUsage', instance: 'db-03:9100', role: 'postgres-replica', mountpoint: '/var/lib/postgresql' } };
    const response = await request<{ results: { incidentId: string; alertKey: string }[] }>(live, '/webhooks/alertmanager',
      202, { version: '4', status: 'firing', alerts: [alert] });
    assert.equal(response.results[0].alertKey, alert.fingerprint + ':' + alert.startsAt);
    const { incidentId } = response.results[0];
    const pending = await incidentState(live, incidentId, 'awaiting_handover');
    assert(pending.incident.handover_reason);
    assert.match(JSON.stringify(verifiedTool(pending.turns[0], 'inspect_large_paths', 'db-03').result), /EACCES/);
    await inputAction(live, incidentId, 'followups', 409);
    await inputAction(live, incidentId, 'takeover', 200);
    await incidentState(live, incidentId, 'taken_over');
    await inputAction(live, incidentId, 'followups', 202);
    const followed = await until('db followup', async () => {
      const item = await detail(live, incidentId);
      assert.notEqual(item.incident.status, 'failed', item.incident.error ?? '');
      return item.turns[1]?.status === 'done' ? item : undefined;
    });
    assert(followed.turns[1].response_text);
    assert.equal(followed.incident.conversation_id, pending.incident.conversation_id);
    assert.equal(readSql(liveDir, 'pi.sqlite', db => db.prepare(
      'SELECT conversation_id FROM submissions WHERE id = ?').get(followed.turns[1].submission_id)?.conversation_id),
    pending.incident.conversation_id);
  });

  await check(3, 'cache-04 transient evidence survives recovery and read-only closure', async () => {
    const { incidentId, alertId } = await sandbox(live, 'cache-04', 'fire');
    const investigated = await until('cache initial', async () => {
      const current = await detail(live, incidentId);
      assert.notEqual(current.incident.status, 'failed', current.incident.error ?? '');
      return current.turns[0]?.status === 'done' ? current : undefined;
    });
    assert.match(JSON.stringify(verifiedTool(investigated.turns[0], 'inspect_large_paths', 'cache-04').result), /temp-19283\.rdb/);
    await sandbox(live, 'cache-04', 'mutate_recover', alertId);
    await sandbox(live, 'cache-04', 'resolve', alertId);
    const closed = await incidentState(live, incidentId, 'closed');
    assert.equal(closed.incident.assignee, null);
    assert.match(closed.incident.final_summary ?? '', /temp-19283\.rdb/);
    const record = (await knowledge(live)).find(item => item.incident_id === incidentId);
    assert.equal(record?.was_transient, 1);
    assert.match(record.evidence_highlights, /temp-19283\.rdb/);
    await inputAction(live, incidentId, 'takeover', 409);
    await inputAction(live, incidentId, 'followups', 409);
  });

  await check(4, 'worker-02 resolved during initial turn preserves PID 4182', async () => {
    const { incidentId, alertId } = await sandbox(live, 'worker-02', 'fire');
    const running = await until('worker initial running', async () => {
      const current = await detail(live, incidentId);
      return current.turns[0]?.status === 'running' ? current : undefined;
    });
    await sandbox(live, 'worker-02', 'resolve', alertId);
    const pending = await detail(live, incidentId);
    assert.equal(pending.incident.active_turn_id, running.turns[0].id);
    assert.equal(pending.incident.pending_close, 1);
    assert.equal(pending.turns[0].status, 'running');
    const closed = await incidentState(live, incidentId, 'closed');
    assert.deepEqual(closed.turns.map(turn => [turn.kind, turn.status]), [['initial', 'done'], ['close_summary', 'done']]);
    assert.match(JSON.stringify(verifiedTool(closed.turns[0], 'inspect_deleted_open_files', 'worker-02').result), /4182/);
    assert.match(closed.turns[0].response_text ?? '', /4182/);
  });

  await check(5, 'web-02 reuses web-01 history and measures the current host', async () => {
    assert(web01, 'Scenario 1 must have archived web-01');
    const { incidentId } = await sandbox(live, 'web-02', 'fire');
    const diagnosed = await incidentState(live, incidentId, 'diagnosed');
    const turn = diagnosed.turns[0];
    const history = verifiedTool(turn, 'search_past_incidents').result as { items: KnowledgeRecord[] };
    assert(history.items.some(row => row.incident_id === web01 && row.host === 'web-01'));
    assert.match(JSON.stringify(verifiedTool(turn, 'inspect_disk_usage', 'web-02').result), /"usedPercent":91/);
    verifiedTool(turn, 'inspect_large_paths', 'web-02');
    const assessment = JSON.parse(diagnosed.incident.latest_assessment_json ?? 'null') as AssessmentPayload;
    assert(assessment.historicalReferences.some(ref => ref.incidentId === web01 && ref.host === 'web-01'));
    assert.match(assessment.currentEvidence.join(' '), /web-02/);
    assert.match(assessment.currentEvidence.join(' '), /91/);
  });

  await check(6, 'SIGKILL in the submission-link gap and before tool commit, restart with one durable input', async () => {
    const before = await launch(crashDir, 'submission-before-link');
    const beforeHealth = await request<{ boot: string }>(before, '/health', 200);
    const { incidentId } = await sandbox(before, 'web-01', 'fire');
    const point = await until('crash window', () => before.logs.find(log => log.event === 'crash_window'), 15_000);
    assert.equal(point.point, 'submission-before-link');
    assert.equal(point.incidentId, incidentId);
    const original = await detail(before, incidentId);
    const first = original.turns[0];
    assert.equal(first.status, 'running');
    assert.equal(first.submission_id, null);
    assert.equal(first.request_id, point.requestId);
    assert.equal(original.incident.conversation_id, point.conversationId);
    await terminate(before, 'SIGKILL');

    const replay = await launch(crashDir, 'tool-before-commit');
    const toolPoint = await until('before tool commit', () => replay.logs.find(log =>
      log.event === 'crash_window' && log.point === 'tool-before-commit'), 60_000);
    const linked = await detail(replay, incidentId);
    assert.equal(linked.turns[0].submission_id, point.submissionId);
    assert.equal(linked.turns[0].status, 'running');
    await terminate(replay, 'SIGKILL');

    const after = await launch(crashDir);
    assert.notEqual((await request<{ boot: string }>(after, '/health', 200)).boot, beforeHealth.boot);
    const restored = await incidentState(after, incidentId, 'diagnosed');
    assert.equal(restored.incident.conversation_id, point.conversationId);
    assert.equal(restored.turns.length, 1);
    assert.equal(restored.turns[0].request_id, point.requestId);
    assert.equal(restored.turns[0].submission_id, point.submissionId);
    assert.match(restored.turns[0].response_text ?? '', /application\.log/);
    assert.equal(verifiedTool(restored.turns[0], 'inspect_disk_usage', 'web-01').toolCallId, toolPoint.callId);
    const submits = readSql(crashDir, 'pi.sqlite', db => db.prepare(`
      SELECT id, status, json_extract(record, '$.entry') AS input FROM submissions
      WHERE conversation_id = ? AND request_id = json_quote(?)`).all(point.conversationId!, point.requestId!));
    assert.equal(submits.length, 1);
    assert.equal(submits[0].status, 'done');
    assert.equal(submits[0].id, point.submissionId);
    const inputs = readSql(crashDir, 'pi.sqlite', db => db.prepare(`SELECT id FROM entries
      WHERE conversation_id = ? AND json_extract(record, '$.model[0].role') = 'user'`).all(point.conversationId!));
    assert.deepEqual(inputs.map(row => row.id), [submits[0].input]);
  });

  await check(7, 'orphan resolved is audited and creates no incident', async () => {
    const before = await request<{ items: Incident[] }>(live, '/api/incidents', 200);
    const payload = { alertId: 'verify-orphan', status: 'resolved' };
    assert.deepEqual(await request(live, '/webhooks/alerts', 200, payload), { ok: true, ignored: true });
    const after = await request<{ items: Incident[] }>(live, '/api/incidents', 200);
    assert.deepEqual(after.items.map(item => item.id).sort(), before.items.map(item => item.id).sort());
    const audit = readSql(liveDir, 'app.sqlite', db => db.prepare(
      'SELECT incident_id, event_type, disposition FROM incident_events WHERE alert_key = ?').get(payload.alertId));
    assert.equal(audit?.incident_id, null);
    assert.equal(audit.event_type, 'resolved');
    assert.equal(audit.disposition, 'ignored_orphan');
  });
} finally {
  for (const service of services) {
    await terminate(service, 'SIGTERM').catch(async error => {
      console.error('Shutdown failed', String(error));
      await terminate(service, 'SIGKILL');
    });
  }
}
const passed = results.filter(Boolean).length;
console.log(passed + '/7 assertions passed');
if (passed !== 7) process.exitCode = 1;
