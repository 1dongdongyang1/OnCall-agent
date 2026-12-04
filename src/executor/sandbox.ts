import type { AppDb } from '../db/app-db.ts';
import { now } from '../db/app-db.ts';
import { HttpError } from '../ingestion/adapters.ts';
import type { HostExecutor } from './types.ts';

const GiB = 1024 ** 3;
const fixtures = {
  'web-01': { role: 'api-gateway', mount: '/var/log', percent: 94, large: 82,
    path: '/var/log/app/application.log', service: 'app-gateway', log: 'logrotate skipped: permission error on state file' },
  'worker-02': { role: 'batch-worker', mount: '/data', percent: 92, large: 18,
    path: '/data/exports', service: 'export-worker', log: 'export job still running' },
  'db-03': { role: 'postgres-replica', mount: '/var/lib/postgresql', percent: 95, large: 0,
    path: '', service: 'postgres', log: 'checkpoint starting: wal' },
  'cache-04': { role: 'redis-cache', mount: '/var/lib/redis', percent: 93, large: 68,
    path: '/var/lib/redis/temp-19283.rdb', service: 'redis', log: 'Background saving started' },
  'web-02': { role: 'api-gateway', mount: '/var/log', percent: 91, large: 78,
    path: '/var/log/app/application.log', service: 'app-gateway', log: 'logrotate skipped: permission error on state file' },
};

export function scenario(host: string) {
  if (!Object.hasOwn(fixtures, host)) throw new HttpError(404, 'Unknown sandbox host');
  return fixtures[host as keyof typeof fixtures];
}

export class Sandbox implements HostExecutor {
  readonly name = 'sandbox';
  private readonly db: AppDb;

  constructor(db: AppDb) { this.db = db; }

  reset(host: string) {
    this.db.run('DELETE FROM sandbox_state WHERE host = ?', host);
  }

  recover(host: string) {
    scenario(host);
    if (host !== 'cache-04') throw new HttpError(409, 'This scenario has no simulated recovery');
    this.db.run('INSERT INTO sandbox_state VALUES (?, 1) ON CONFLICT(host) DO UPDATE SET recovered = 1', host);
  }

  private recovered(host: string) {
    return !!this.db.one('SELECT 1 FROM sandbox_state WHERE host = ? AND recovered = 1', host);
  }

  async getDiskUsage(host: string) {
    const fixture = scenario(host);
    const usedPercent = this.recovered(host) ? 25 : fixture.percent;
    return { host, collectedAt: now(), mounts: [{ mount: fixture.mount, totalBytes: 100 * GiB,
      usedBytes: usedPercent * GiB, availBytes: (100 - usedPercent) * GiB, usedPercent, inodeUsedPercent: 16 }] };
  }

  async listLargePaths(host: string, path: string, limit = 10) {
    const fixture = scenario(host);
    const under = (ancestor: string, child: string) => ancestor === '/' || child === ancestor || child.startsWith(ancestor + '/');
    if (host === 'db-03' && (under(path, fixture.mount) || under(fixture.mount, path))) {
      return { host, path, entries: [], accessDenied: true,
        errorMessage: 'EACCES: read-only agent lacks permission on encrypted pgdata volume' };
    }
    const entries = fixture.path && under(path, fixture.path) && !this.recovered(host)
      ? [{ path: fixture.path, type: host === 'worker-02' ? 'dir' as const : 'file' as const,
          bytes: fixture.large * GiB, modifiedAt: '2026-12-04T18:00:00Z' }]
      : [];
    return { host, path, entries: entries.slice(0, limit) };
  }

  async listDeletedOpenFiles(host: string) {
    scenario(host);
    return { host, files: host === 'worker-02' ? [{
      pid: 4182, processName: 'export-worker', user: 'batch', fd: '8w',
      path: '/data/tmp/export-20261204.csv (deleted)', bytes: 74 * GiB,
    }] : [] };
  }

  async inspectServiceLogs(host: string, service: string, lines = 30) {
    const fixture = scenario(host);
    return { service, lines: fixture.service === service ? [fixture.log].slice(0, lines) : [] };
  }
}
