import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Coordinator } from './agent/coordinator.ts';
import { context, openRuntime } from './agent/runtime.ts';
import { createTools } from './agent/tools.ts';
import { loadConfig } from './config.ts';
import { AppDb } from './db/app-db.ts';
import type { Incident } from './db/types.ts';
import { Sandbox, scenario } from './executor/sandbox.ts';
import { SshReadonly } from './executor/ssh-readonly.ts';
import { alertmanager, field, HttpError, object, unified } from './ingestion/adapters.ts';

const config = loadConfig();
const boot = randomUUID();
const page = new URL('./web/index.html', import.meta.url);
const clients = new Set<ServerResponse>();
const log = (event: string, fields: object = {}) => console.log(JSON.stringify({ event, boot, pid: process.pid, ...fields }));
function sanitize(error: unknown) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [config.apiKey, config.authToken]) if (secret) message = message.replaceAll(secret, '[redacted]');
  return message.slice(0, 1000);
}

async function hold(point: string, info: object) {
  if (config.holdAt !== point) return;
  log('crash_window', { point, ...info });
  await new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Verifier did not kill the process at ' + point)), 30_000);
    timer.unref();
  });
}

function emit(event: string, data: object) {
  const message = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const client of clients) {
    if (!client.write(message)) client.destroy();
  }
}

await mkdir(config.dataDir, { recursive: true });
const db = new AppDb(join(config.dataDir, 'app.sqlite'));
const executor = config.executor === 'sandbox' ? new Sandbox(db)
  : new SshReadonly(process.env.ONCALL_SSH_HOSTS?.split(',').map(host => host.trim()) ?? []);
const runtime = await openRuntime(config, createTools(db, executor, hold));
const coordinator = new Coordinator(db, runtime, emit, hold, sanitize);

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage) {
  request.setEncoding('utf8');
  let raw = '';
  let bytes = 0;
  for await (const chunk of request) {
    bytes += Buffer.byteLength(chunk);
    if (bytes <= 256 * 1024) raw += chunk;
  }
  if (bytes > 256 * 1024) throw new HttpError(413, 'Request body is too large');
  try { return JSON.parse(raw) as unknown; }
  catch { throw new HttpError(400, 'Invalid JSON body'); }
}

function webhookResponse(receipt: ReturnType<Coordinator['ingest']>) {
  const { incidentId, status, disposition } = receipt;
  return disposition === 'ignored_orphan' ? { code: 200, data: { ok: true, ignored: true } }
    : disposition === 'duplicate' ? { code: 200, data: { ok: true, incidentId, duplicate: true } }
    : { code: 202, data: { ok: true, incidentId, status, duplicate: false } };
}

let stopping = false;
const server = createServer(async (request, response) => {
  try {
    if (stopping) throw new HttpError(503, 'Service is shutting down');
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET') {
      if (pathname === '/') {
        const html = await readFile(page);
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
        return;
      }
      if (pathname === '/health') return json(response, 200, { ok: true, boot, model: config.model, executor: executor.name });
      if (pathname === '/api/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        clients.add(response);
        response.once('close', () => clients.delete(response));
        response.write(': connected\n\n');
        return;
      }
      if (pathname === '/api/incidents') {
        const filters = [['status', 'status'], ['host', 'host'], ['alertType', 'alert_type']] as const;
        const active = filters.flatMap(([query, column]) => {
          const value = searchParams.get(query);
          return value ? [{ column, value }] : [];
        });
        return json(response, 200, { items: db.all<Incident>(`SELECT * FROM incidents
          ${active.length ? 'WHERE ' + active.map(({ column }) => column + ' = ?').join(' AND ') : ''}
          ORDER BY updated_at DESC, rowid DESC`, ...active.map(({ value }) => value)) });
      }
      if (pathname === '/api/knowledge') {
        const limit = Number(searchParams.get('limit') ?? 20);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'Invalid limit');
        return json(response, 200, { items: db.knowledge({ q: searchParams.get('q') ?? undefined,
          alertType: searchParams.get('alertType') ?? undefined, hostRole: searchParams.get('hostRole') ?? undefined, limit }) });
      }
      const match = pathname.match(/^\/api\/incidents\/([\w-]+)$/);
      if (match) {
        const id = match[1];
        const incident = db.incident(id);
        if (!incident) throw new HttpError(404, 'Incident not found');
        return json(response, 200, { incident, turns: db.turns(id),
          events: db.all('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY received_at, rowid', id) });
      }
    }
    if (request.method === 'POST') {
      if (pathname === '/webhooks/alerts') {
        const event = unified(await body(request));
        const receipt = webhookResponse(coordinator.ingest(event));
        return json(response, receipt.code, receipt.data);
      }
      if (pathname === '/webhooks/alertmanager') {
        const alerts = alertmanager(await body(request));
        return json(response, 202, { ok: true, results: alerts.map(alert => {
          const { alertKey, disposition, incidentId } = coordinator.ingest(alert);
          return { alertKey, disposition, incidentId };
        }) });
      }
      const incidentAction = pathname.match(/^\/api\/incidents\/([\w-]+)\/(takeover|followups)$/);
      if (incidentAction) {
        const data = object(await body(request));
        const operator = field(data.operator, 'operator');
        const id = incidentAction[1];
        if (incidentAction[2] === 'takeover') return json(response, 200, { incident: coordinator.takeover(id, operator) });
        return json(response, 202, { turn: coordinator.followup(id, operator, field(data.message, 'message', 8000)) });
      }
      const sandboxAction = pathname.match(/^\/api\/sandbox\/scenarios\/([\w-]+)\/trigger$/);
      if (sandboxAction && executor instanceof Sandbox) {
        const host = sandboxAction[1];
        const fixture = scenario(host);
        const data = object(await body(request));
        const action = data.action;
        if (action !== 'fire' && action !== 'resolve' && action !== 'mutate_recover') throw new HttpError(400, 'Invalid scenario action');
        const latest = action === 'fire' ? undefined : db.one<{ alert_key: string }>(`SELECT i.alert_key FROM incidents i
          WHERE i.host = ? AND EXISTS (SELECT 1 FROM incident_events e WHERE e.incident_id = i.id AND e.source = 'sandbox')
          ORDER BY i.created_at DESC, i.rowid DESC LIMIT 1`, host);
        const alertId = data.alertId ?? latest?.alert_key ?? 'sandbox:' + host + ':' + randomUUID();
        const event = unified({ alertId, status: action === 'fire' ? 'firing' : 'resolved', host,
          hostRole: fixture.role, title: host + ' ' + fixture.mount + ' 磁盘使用率 ' + fixture.percent + '%',
          metrics: { mount: fixture.mount, usedPercent: fixture.percent } }, 'sandbox');
        const existing = db.one<Incident>('SELECT * FROM incidents WHERE alert_key = ?', event.alertKey);
        if (existing && existing.host !== host) throw new HttpError(409, 'Alert ID belongs to another host');
        if (action === 'mutate_recover') {
          executor.recover(host);
          return json(response, 202, { ok: true, scenario: host, alertId, action });
        }
        const receipt = coordinator.ingest(event);
        if (action === 'fire' && receipt.disposition === 'accepted') executor.reset(host);
        return json(response, 202, { ...webhookResponse(receipt).data, scenario: host, alertId, action });
      }
    }
    throw new HttpError(404, 'Not found');
  } catch (error) {
    if (error instanceof HttpError) return json(response, error.status, { error: error.message });
    log('http_error', { error: sanitize(error) });
    json(response, 500, { error: 'Internal error' });
  }
});

const heartbeat = setInterval(() => {
  for (const client of clients) if (!client.write(': heartbeat\n\n')) client.destroy();
}, 15_000);
heartbeat.unref();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  coordinator.stop();
  clearInterval(heartbeat);
  for (const client of clients) client.end();
  const deadline = setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10_000);
  deadline.unref();
  try {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.harness.close(context);
    await coordinator.idle();
    db.close();
  } catch (error) {
    log('shutdown_error', { error: sanitize(error) });
    process.exitCode = 1;
  } finally { clearTimeout(deadline); }
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
server.listen(config.port, '127.0.0.1', () => {
  const address = server.address();
  log('ready', { port: typeof address === 'object' ? address?.port : config.port, model: config.model });
  coordinator.recover();
});
