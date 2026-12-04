import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { now } from '../db/app-db.ts';
import type { HostExecutor } from './types.ts';

const exec = promisify(execFile);
const hostPattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}(?![\s\S])/;
const pathPattern = /^\/[a-zA-Z0-9._/-]{0,511}(?![\s\S])/;
const servicePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}(?![\s\S])/;

function bounded(value: number, limit: number) {
  if (!Number.isInteger(value) || value < 1 || value > limit) throw new Error('Invalid result limit');
  return value;
}

function denied(error: unknown) {
  return /permission denied|operation not permitted/i.test(String(error));
}

export class SshReadonly implements HostExecutor {
  readonly name = 'ssh';
  private readonly hosts: ReadonlySet<string>;

  constructor(hosts: string[]) {
    if (!hosts.length || hosts.some(host => !hostPattern.test(host))) throw new Error('Set valid ONCALL_SSH_HOSTS');
    this.hosts = new Set(hosts);
  }

  private async read(host: string, command: string[]) {
    if (!hostPattern.test(host) || !this.hosts.has(host)) throw new Error('SSH host is outside the configured allowlist');
    const { stdout } = await exec('ssh', ['-F', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=5', '--', host, 'LC_ALL=C', ...command],
    { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout.trim();
  }

  async getDiskUsage(host: string) {
    const stdout = await this.read(host, ['df', '-PB1']);
    const inodes = await this.read(host, ['df', '-Pi']);
    const parse = (output: string) => output.split('\n').slice(1).flatMap(line => {
      const match = line.match(/^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/);
      return match ? [{ mount: match[5], totalBytes: Number(match[1]), usedBytes: Number(match[2]),
        availBytes: Number(match[3]), usedPercent: Number(match[4]) }] : [];
    });
    const inodeUsage = new Map(parse(inodes).map(row => [row.mount, row.usedPercent]));
    const mounts = parse(stdout).map(row => ({ ...row, inodeUsedPercent: inodeUsage.get(row.mount) ?? -1 }));
    if (!mounts.length) throw new Error('No readable df measurements');
    return { host, collectedAt: now(), mounts };
  }

  async listLargePaths(host: string, path: string, limit = 10) {
    if (!pathPattern.test(path) || path.split('/').includes('..')) throw new Error('Invalid SSH path');
    bounded(limit, 100);
    try {
      const directory = path.endsWith('/') ? path + '.' : path + '/.';
      const stdout = await this.read(host, ['du', '-x', '-B1', '-d', '2', '--time', '--time-style=+%s', '--', directory]);
      const entries = stdout.split('\n').flatMap(line => {
        const [bytes, modifiedAt, entry] = line.split('\t');
        return entry ? [{ bytes: Number(bytes), modifiedAt: new Date(Number(modifiedAt) * 1000).toISOString(),
          path: posix.normalize(entry), type: 'dir' as const, note: 'Directory aggregate from du' }] : [];
      });
      return { host, path, entries: entries.sort((a, b) => b.bytes - a.bytes).slice(0, limit) };
    } catch (error) {
      if (!denied(error)) throw error;
      return { host, path, entries: [], accessDenied: true, errorMessage: 'EACCES: SSH path read denied' };
    }
  }

  async listDeletedOpenFiles(host: string) {
    try {
      const stdout = await this.read(host, ['lsof', '+L1']);
      return { host, files: stdout.split('\n').slice(1).flatMap(line => {
        const [processName, pid, user, fd, , , size, , , ...path] = line.trim().split(/\s+/);
        return /^\d+$/.test(pid) && /^\d+$/.test(size) ? [{
          pid: Number(pid), processName, user, fd, bytes: Number(size), path: path.join(' '),
        }] : [];
      }) };
    } catch (error) {
      if (denied(error)) return { host, files: [], accessDenied: true, errorMessage: 'EACCES: SSH lsof denied' };
      const failure = error as { code?: number; stderr?: string; stdout?: string };
      if (failure.code === 1 && !failure.stderr?.trim() && !failure.stdout?.trim()) return { host, files: [] };
      throw error;
    }
  }

  async inspectServiceLogs(host: string, service: string, lines = 30) {
    if (!servicePattern.test(service)) throw new Error('Invalid SSH service');
    const output = await this.read(host, ['journalctl', '-u', service, '-n', String(bounded(lines, 200)), '--no-pager']);
    return { service, lines: output ? output.split('\n') : [] };
  }
}
