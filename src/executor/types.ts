export interface DiskMountUsage {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPercent: number;
  inodeUsedPercent: number;
}

export interface PathUsageEntry {
  path: string;
  type: 'file' | 'dir';
  bytes: number;
  modifiedAt: string;
  note?: string;
}

export interface DeletedOpenFile {
  pid: number;
  processName: string;
  user: string;
  fd: string;
  path: string;
  bytes: number;
}

export interface LogTailResult {
  service: string;
  lines: string[];
}

export interface HostExecutor {
  readonly name: string;
  getDiskUsage(host: string): Promise<{ host: string; collectedAt: string; mounts: DiskMountUsage[] }>;
  listLargePaths(host: string, path: string, limit?: number): Promise<{ host: string; path: string; entries: PathUsageEntry[]; accessDenied?: boolean; errorMessage?: string }>;
  listDeletedOpenFiles(host: string): Promise<{ host: string; files: DeletedOpenFile[]; accessDenied?: boolean; errorMessage?: string }>;
  inspectServiceLogs(host: string, service: string, lines?: number): Promise<LogTailResult>;
}
