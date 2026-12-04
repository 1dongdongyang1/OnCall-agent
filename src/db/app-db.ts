import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Incident, KnowledgeRecord, Turn, TurnKind } from './types.ts';

const schema = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS incidents (
  id                TEXT PRIMARY KEY,
  alert_key         TEXT NOT NULL UNIQUE,
  alert_type        TEXT NOT NULL,
  host              TEXT NOT NULL,
  host_role         TEXT NOT NULL DEFAULT 'unknown',
  severity          TEXT NOT NULL DEFAULT 'warning',
  title             TEXT NOT NULL,
  metrics_json      TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'investigating',
  assignee          TEXT,
  conversation_id   INTEGER,
  active_turn_id    TEXT,
  pending_close     INTEGER NOT NULL DEFAULT 0,
  latest_assessment_json TEXT,
  handover_reason   TEXT,
  final_summary     TEXT,
  error             TEXT,
  fired_at          TEXT NOT NULL,
  last_fired_at     TEXT NOT NULL,
  resolved_at       TEXT,
  closed_at         TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS idx_incidents_host ON incidents(host);

CREATE TABLE IF NOT EXISTS incident_events (
  id                TEXT PRIMARY KEY,
  incident_id       TEXT,
  alert_key         TEXT NOT NULL,
  source            TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  disposition       TEXT NOT NULL,
  received_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_alert_key ON incident_events(alert_key);

CREATE TABLE IF NOT EXISTS incident_turns (
  id                TEXT PRIMARY KEY,
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,
  kind              TEXT NOT NULL,
  actor             TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  request_id        TEXT NOT NULL UNIQUE,
  submission_id     INTEGER,
  status            TEXT NOT NULL DEFAULT 'queued',
  response_text     TEXT,
  assessment_json   TEXT,
  tool_trace_json   TEXT NOT NULL DEFAULT '[]',
  error             TEXT,
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  finished_at       TEXT,
  UNIQUE(incident_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_turns_incident_seq ON incident_turns(incident_id, seq);

CREATE TABLE IF NOT EXISTS knowledge_base (
  id                  TEXT PRIMARY KEY,
  incident_id         TEXT NOT NULL UNIQUE REFERENCES incidents(id),
  alert_type          TEXT NOT NULL,
  host                TEXT NOT NULL,
  host_role           TEXT NOT NULL,
  root_cause_category TEXT NOT NULL,
  root_cause_summary  TEXT NOT NULL,
  evidence_highlights TEXT NOT NULL,
  resolution_notes    TEXT NOT NULL,
  was_transient       INTEGER NOT NULL DEFAULT 0,
  tags                TEXT NOT NULL DEFAULT '',
  closed_at           TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  knowledge_id UNINDEXED,
  alert_type,
  host,
  host_role,
  root_cause_category,
  root_cause_summary,
  evidence_highlights,
  resolution_notes,
  tags
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_running_turn ON incident_turns(incident_id) WHERE status = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS idx_initial_turn ON incident_turns(incident_id) WHERE kind = 'initial';
CREATE UNIQUE INDEX IF NOT EXISTS idx_close_turn ON incident_turns(incident_id) WHERE kind = 'close_summary';
CREATE TABLE IF NOT EXISTS sandbox_state (host TEXT PRIMARY KEY, recovered INTEGER NOT NULL);
`;

export const now = () => new Date().toISOString();
export const newId = (prefix: string) => prefix + '_' + randomUUID();

export class AppDb {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(schema);
  }

  close() { this.db.close(); }
  one<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined; }
  all<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as T[]; }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  incident(id: string) { return this.one<Incident>('SELECT * FROM incidents WHERE id = ?', id); }
  turns(id: string) { return this.all<Turn>('SELECT * FROM incident_turns WHERE incident_id = ? ORDER BY seq', id); }
  turn(id: string) { return this.one<Turn>('SELECT * FROM incident_turns WHERE id = ?', id); }

  enqueue(incidentId: string, kind: TurnKind, actor: string, prompt: string): Turn {
    const id = newId('turn');
    const requestId = kind === 'close_summary' ? 'close:' + incidentId : id;
    this.run(`INSERT INTO incident_turns(id, incident_id, seq, kind, actor, prompt, request_id, created_at)
      SELECT ?, ?, coalesce(max(seq), 0) + 1, ?, ?, ?, ?, ? FROM incident_turns WHERE incident_id = ?`,
    id, incidentId, kind, actor, prompt, requestId, now(), incidentId);
    return this.turn(id)!;
  }

  addKnowledge(row: KnowledgeRecord) {
    const indexed = [row.id, row.alert_type, row.host, row.host_role, row.root_cause_category,
      row.root_cause_summary, row.evidence_highlights, row.resolution_notes, row.tags] as const;
    this.run(`INSERT INTO knowledge_base(id, alert_type, host, host_role, root_cause_category, root_cause_summary,
      evidence_highlights, resolution_notes, tags, incident_id, was_transient, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...indexed, row.incident_id, row.was_transient, row.closed_at);
    this.run('INSERT INTO knowledge_fts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ...indexed);
  }

  knowledge({ q, alertType, hostRole, limit }: { q?: string; alertType?: string; hostRole?: string; limit: number }) {
    const tokens = q?.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 32) ?? [];
    if (q?.trim() && !tokens.length) return [];
    const match = tokens.map(token => '"' + token + '"').join(' OR ');
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (match) { where.push('knowledge_fts MATCH ?'); args.push(match); }
    if (alertType) { where.push('k.alert_type = ?'); args.push(alertType); }
    if (hostRole) { where.push('k.host_role = ?'); args.push(hostRole); }
    return this.all<KnowledgeRecord>(`SELECT k.* FROM knowledge_base k
      ${match ? 'JOIN knowledge_fts ON k.id = knowledge_fts.knowledge_id' : ''}
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${match ? 'bm25(knowledge_fts), ' : ''} k.closed_at DESC, k.id LIMIT ?`, ...args, limit);
  }
}
