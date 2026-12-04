import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { Coordinator } from '../src/agent/coordinator.ts';
import { AppDb } from '../src/db/app-db.ts';
import { SshReadonly } from '../src/executor/ssh-readonly.ts';
import { alertmanager, unified } from '../src/ingestion/adapters.ts';

const fire = { alertId: 'run-1', status: 'firing', host: 'web-01' };
const startsAt = '2026-12-04T18:00:00.123456789Z';
const assessment = {
  outcome: 'diagnosed', rootCauseCategory: 'log_growth', rootCauseSummary: 'unverified root cause',
  currentEvidence: ['unverified evidence'], historicalReferences: [], missingEvidence: [], nextStepsForHuman: [],
};
const traceItem = (toolName, result, args = { host: fire.host }, isError = false) =>
  ({ toolName, toolCallId: toolName, arguments: args, result, isError });
const diagnosis = traceItem('record_assessment', assessment);

function fixture(t, emit = () => {}) {
  const db = new AppDb(':memory:');
  t.after(() => db.close());
  const coordinator = new Coordinator(db, {}, emit, async () => {}, String);
  return { db, coordinator };
}

test('empty, denied, failed, and wrong-host results cannot establish live evidence', async t => {
  const cases = [
    ['empty mounts', traceItem('inspect_disk_usage', { host: fire.host, mounts: [] })],
    ['denied paths', traceItem('inspect_large_paths', { host: fire.host, entries: ['unverified'], accessDenied: true })],
    ['failed logs', traceItem('inspect_service_logs', { host: fire.host, lines: ['unverified'] }, { host: fire.host }, true)],
    ['other target', traceItem('inspect_service_logs', { host: 'web-02', lines: ['unverified'] }, { host: 'web-02' })],
    ['other result host', traceItem('inspect_disk_usage', { host: 'web-02', mounts: [{ mount: '/' }] })],
    ['empty deleted files', traceItem('inspect_deleted_open_files', { host: fire.host, files: [] })],
    ['empty logs', traceItem('inspect_service_logs', { host: fire.host, lines: [] })],
    ['history', traceItem('search_past_incidents', { items: [assessment] })],
  ];
  for (const [name, evidence] of cases) {
    await t.test(name, async t => {
      const { db, coordinator } = fixture(t);
      coordinator.execute = async () => ({ response: 'unverified root cause', trace: [evidence, diagnosis] });
      const { incidentId } = coordinator.ingest(unified(fire));
      await coordinator.idle();
      assert.equal(db.incident(incidentId).status, 'awaiting_handover');
      assert.deepEqual(JSON.parse(db.incident(incidentId).latest_assessment_json).currentEvidence, []);
    });
  }
});

test('ungrounded diagnosis is blocked in the timeline, followup, and knowledge archive', async t => {
  const { db, coordinator } = fixture(t);
  coordinator.execute = async () => ({ response: 'unverified root cause', trace: [diagnosis] });
  const { incidentId } = coordinator.ingest(unified(fire));
  await coordinator.idle();
  assert.equal(db.incident(incidentId).status, 'awaiting_handover');
  coordinator.takeover(incidentId, 'Alice');
  coordinator.followup(incidentId, 'Alice', 'What happened?');
  await coordinator.idle();
  coordinator.ingest(unified({ alertId: fire.alertId, status: 'resolved' }));
  await coordinator.idle();
  assert.deepEqual(db.turns(incidentId).map(turn => turn.response_text.includes('unverified root cause')), [false, false, false]);
  assert.equal(JSON.parse(db.incident(incidentId).latest_assessment_json).outcome, 'needs_handover');
  assert.equal(db.knowledge({ limit: 1 })[0].evidence_highlights, '');
  assert.equal(db.knowledge({ limit: 1 })[0].root_cause_category, 'unknown');
});

test('work arriving as a drain finishes starts without another event', async t => {
  let enqueued;
  const { db, coordinator } = fixture(t, (event, { incidentId, seq }) => {
    if (event !== 'turn.completed' || seq !== 1) return;
    enqueued = Promise.resolve().then(() => {
      coordinator.takeover(incidentId, 'Alice');
      coordinator.followup(incidentId, 'Alice', 'Check again');
    });
  });
  coordinator.execute = async () => ({ response: 'report', trace: [] });
  const { incidentId } = coordinator.ingest(unified(fire));
  await coordinator.idle();
  await enqueued;
  await coordinator.idle();
  assert.deepEqual(db.turns(incidentId).map(turn => turn.status), ['done', 'done']);
});

test('mixed firing and resolved are serialized, only queued followups are cancelled, and duplicates are audited', async t => {
  const { db, coordinator } = fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  coordinator.execute = async (_incident, turn) => {
    if (turn.kind === 'followup') {
      entered.resolve();
      await release.promise;
    }
    return { response: 'report', trace: [] };
  };
  const batch = alertmanager({ version: '4', alerts: [
    { fingerprint: 'first', startsAt, status: 'firing', labels: { instance: 'web-01:9100' } },
    { fingerprint: 'first', startsAt, status: 'resolved', endsAt: '0001-01-01T00:00:00Z' },
  ] });
  const [first, resolved] = batch.map(event => coordinator.ingest(event));
  assert.equal(resolved.incidentId, first.incidentId);
  await coordinator.idle();
  assert.deepEqual(db.turns(first.incidentId).map(turn => [turn.kind, turn.status]), [['initial', 'done'], ['close_summary', 'done']]);
  assert.equal(coordinator.ingest(batch[0]).disposition, 'duplicate');
  assert.equal(coordinator.ingest(batch[1]).disposition, 'duplicate');
  const { incidentId } = coordinator.ingest(unified(fire));
  await coordinator.idle();
  coordinator.takeover(incidentId, 'Alice');
  coordinator.followup(incidentId, 'Alice', 'In flight');
  await entered.promise;
  coordinator.followup(incidentId, 'Alice', 'Queued');
  const close = unified({ alertId: fire.alertId, status: 'resolved' });
  assert.equal(coordinator.ingest(close).disposition, 'accepted');
  assert.equal(coordinator.ingest(close).disposition, 'duplicate');
  assert.throws(() => coordinator.takeover(incidentId, 'Bob'), { status: 409 });
  assert.throws(() => coordinator.followup(incidentId, 'Alice', 'Too late'), { status: 409 });
  release.resolve();
  await coordinator.idle();
  assert.deepEqual(db.turns(incidentId).map(turn => turn.status), ['done', 'done', 'cancelled', 'done']);
  assert.equal(db.incident(incidentId).status, 'closed');
});

test('webhooks reject invalid calendar, local-time, and extended timestamps', async t => {
  for (const occurredAt of ['2026-02-30T18:00:00Z', '2026-12-04T18:00:00', '+275760-09-13T00:00:00Z', '2026-12-04T24:00:00Z']) {
    await t.test(occurredAt, () => assert.throws(() => unified({ ...fire, occurredAt }), { status: 400 }));
  }
  assert.equal(unified({ ...fire, occurredAt: startsAt }).occurredAt, '2026-12-04T18:00:00.123Z');
});

test('Alertmanager does not mistake a malformed end time for its zero-time sentinel', async t => {
  for (const endsAt of ['0001invalid', 0, '', '0001-08-01T00:00:00Z']) {
    await t.test(String(endsAt), () => {
      const payload = { version: '4', alerts: [{ status: 'resolved', fingerprint: 'abc', startsAt, endsAt }] };
      if (endsAt === '0001-08-01T00:00:00Z') {
        assert.equal(alertmanager(payload)[0].occurredAt, '0001-08-01T00:00:00.000Z');
      } else assert.throws(() => alertmanager(payload), { status: 400 });
    });
  }
});

test('FTS treats punctuation and reserved words as search text', t => {
  const { db, coordinator } = fixture(t);
  coordinator.stop();
  const { incidentId } = coordinator.ingest(unified(fire));
  db.addKnowledge({ id: 'k1', incident_id: incidentId, alert_type: 'disk.high', host: fire.host, host_role: 'gateway',
    root_cause_category: 'log_growth', root_cause_summary: 'logrotate', evidence_highlights: '/var/log',
    resolution_notes: 'review logs', was_transient: 0, tags: '', closed_at: startsAt });
  const search = q => db.knowledge({ q, limit: 10 }).map(row => row.id);
  assert.deepEqual(search('"logrotate" (AND OR NOT) * - : /var/log'), ['k1']);
  assert.deepEqual(search('AND OR NOT'), []);
  assert.deepEqual(search('(*) - : ""'), []);
  assert.deepEqual(search('  '), ['k1']);
});

test('SSH rejects out-of-policy host, unit, path, and limits before collection', async () => {
  const ssh = new SshReadonly(['web-01']);
  await assert.rejects(ssh.getDiskUsage('web-02'), /allowlist/);
  await assert.rejects(ssh.inspectServiceLogs('web-01', '-u'), /service/);
  await assert.rejects(ssh.listLargePaths('web-01', '/var/../log'), /path/);
  await assert.rejects(ssh.listLargePaths('web-01', '/var/log data'), /path/);
  await assert.rejects(ssh.inspectServiceLogs('web-01', 'app.service', 201), /limit/);
});

test('a fresh cache exercise restores the initial fixture without resetting a duplicate firing', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'oncall-test-'));
  const child = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, PORT: '0',
    ONCALL_DATA_DIR: dataDir, ONCALL_EXECUTOR: 'sandbox', ONCALL_HOLD_AT: 'submission-before-link',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_MODEL: 'codex/gpt-6-luna',
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const ready = Promise.withResolvers();
  const timer = setTimeout(() => ready.reject(new Error('Server did not start')), 8000);
  child.stdout.setEncoding('utf8');
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
    const readyLine = output.split('\n').find(line => line.includes('"event":"ready"'));
    if (readyLine) ready.resolve(JSON.parse(readyLine).port);
  });
  exited.then(() => ready.reject(new Error('Server exited before ready')));
  const port = await ready.promise.finally(() => clearTimeout(timer));
  const request = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body) });
  const exercise = (action, alertId) => request('/api/sandbox/scenarios/cache-04/trigger', { action, alertId });
  assert.equal((await request('/webhooks/alerts', '{')).status, 400);
  assert.equal((await request('/webhooks/alerts', { status: 'firing' })).status, 400);
  const db = new AppDb(join(dataDir, 'app.sqlite'));
  try {
    const isRecovered = () => !!db.one('SELECT 1 FROM sandbox_state WHERE host = ? AND recovered = 1', 'cache-04');
    assert.equal((await exercise('fire', 'cache-1')).status, 202);
    assert.equal((await exercise('mutate_recover')).status, 202);
    assert.equal(isRecovered(), true);
    assert.equal((await (await exercise('fire', 'cache-1')).json()).duplicate, true);
    assert.equal(isRecovered(), true);
    assert.equal((await exercise('fire', 'cache-2')).status, 202);
    assert.equal(isRecovered(), false);
  } finally { db.close(); }
});
