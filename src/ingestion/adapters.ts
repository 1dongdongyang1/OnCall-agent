import type { AlertEvent } from '../db/types.ts';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected a JSON object');
  return value as Record<string, unknown>;
}

export function field(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, 'Invalid ' + name);
  return value.trim();
}

function statusOf(value: unknown) {
  if (value !== 'firing' && value !== 'resolved') throw new HttpError(400, 'Invalid alert status');
  return value;
}

function date(value: unknown) {
  const stamp = field(value, 'timestamp');
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:[0-5]\d)$/i.test(stamp)) {
    throw new HttpError(400, 'Invalid timestamp');
  }
  const day = stamp.slice(0, 10);
  const midnight = new Date(day + 'T00:00:00Z');
  const instant = new Date(stamp);
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(day) ||
    !Number.isFinite(instant.getTime())) throw new HttpError(400, 'Invalid timestamp');
  const normalized = instant.toISOString();
  if (normalized.length !== 24) throw new HttpError(400, 'Invalid timestamp');
  return normalized;
}

export function unified(payload: unknown, source: AlertEvent['source'] = 'webhook'): AlertEvent {
  const body = object(payload);
  if (typeof body.alertId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}(?![\s\S])/.test(body.alertId)) {
    throw new HttpError(400, 'Invalid alertId');
  }
  const status = statusOf(body.status);
  const host = status === 'firing' ? field(body.host, 'host') : '';
  return { source, payload, status, host, alertKey: body.alertId,
    alertType: field(body.alertType ?? 'disk.high', 'alertType'),
    hostRole: field(body.hostRole ?? 'unknown', 'hostRole'),
    severity: field(body.severity ?? 'warning', 'severity'),
    title: field(body.title ?? (host || body.alertId), 'title', 1024),
    metrics: body.metrics === undefined ? {} : object(body.metrics),
    occurredAt: body.occurredAt === undefined ? new Date().toISOString() : date(body.occurredAt) };
}

export function alertmanager(payload: unknown): AlertEvent[] {
  const body = object(payload);
  if (body.version !== '4' || !Array.isArray(body.alerts)) throw new HttpError(400, 'Expected Alertmanager v4 alerts array');
  return body.alerts.map(value => {
    const alert = object(value);
    const labels = object(alert.labels ?? {});
    const annotations = object(alert.annotations ?? {});
    const status = statusOf(alert.status);
    const fingerprint = field(alert.fingerprint, 'fingerprint');
    const startsAt = field(alert.startsAt, 'startsAt');
    date(startsAt);
    const endsAt = status === 'resolved' && alert.endsAt !== undefined ? date(alert.endsAt) : undefined;
    const zeroTime = typeof alert.endsAt === 'string' && /^0001-01-01T00:00:00(?:\.0+)?Z$/i.test(alert.endsAt.trim());
    const instance = labels.host || labels.instance || '';
    const host = typeof instance === 'string' ? instance.split(':')[0] : '';
    if (status === 'firing') field(host, 'host');
    const name = field(labels.alertname ?? 'disk.high', 'alertname').toLowerCase();
    return { source: 'alertmanager', status, payload: alert, host,
      alertKey: fingerprint + ':' + startsAt, alertType: name.includes('disk') ? 'disk.high' : name,
      hostRole: field(labels.role || 'unknown', 'role'), severity: field(labels.severity || 'warning', 'severity'),
      title: field(annotations.summary || (host + ' ' + name), 'summary', 1024),
      metrics: typeof labels.mountpoint === 'string' ? { mount: labels.mountpoint } : {},
      occurredAt: endsAt && !zeroTime ? endsAt : new Date().toISOString() };
  });
}
