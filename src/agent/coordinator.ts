import { AppDb, newId, now } from '../db/app-db.ts';
import type { AlertEvent, AssessmentPayload, Disposition, Incident, IncidentStatus, ToolTrace, Turn } from '../db/types.ts';
import { HttpError } from '../ingestion/adapters.ts';
import { closePrompt, followupPrompt, initialPrompt } from './prompts.ts';
import { context, readTurn, type Runtime } from './runtime.ts';
import { hasLiveEvidence } from './tools.ts';

type Receipt = { alertKey: string; disposition: Disposition; incidentId?: string; status?: IncidentStatus };
type Emit = (event: string, data: object) => void;
type Hold = (point: string, info: object) => Promise<void>;
type TurnResult = Awaited<ReturnType<typeof readTurn>>;

function assessmentFrom(trace: ToolTrace[]) {
  return trace.findLast(item => item.toolName === 'record_assessment' && !item.isError &&
    item.result && typeof item.result === 'object')?.result as AssessmentPayload | undefined;
}

const missingLiveEvidence = '尚未采集到有效现场证据';

export class Coordinator {
  private readonly db: AppDb;
  private readonly runtime: Runtime;
  private readonly emit: Emit;
  private readonly hold: Hold;
  private readonly sanitize: (error: unknown) => string;
  private readonly workers = new Map<string, Promise<void>>();
  private readonly wakeRequested = new Set<string>();
  private stopping = false;

  constructor(db: AppDb, runtime: Runtime, emit: Emit, hold: Hold, sanitize: (error: unknown) => string) {
    this.db = db; this.runtime = runtime; this.emit = emit; this.hold = hold; this.sanitize = sanitize;
  }

  ingest(alert: AlertEvent): Receipt {
    const receipt = this.db.transaction((): Receipt => {
      const existing = this.db.one<Incident>('SELECT * FROM incidents WHERE alert_key = ?', alert.alertKey);
      let result: Receipt;
      if (alert.status === 'firing' && !existing) {
        const id = newId('inc');
        const stamp = now();
        this.db.run(`INSERT INTO incidents(id, alert_key, alert_type, host, host_role, severity, title, metrics_json,
          fired_at, last_fired_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, alert.alertKey, alert.alertType, alert.host, alert.hostRole, alert.severity, alert.title,
        JSON.stringify(alert.metrics), alert.occurredAt, alert.occurredAt, stamp, stamp);
        this.db.enqueue(id, 'initial', 'system', initialPrompt(alert));
        result = { alertKey: alert.alertKey, disposition: 'accepted', incidentId: id, status: 'investigating' };
      } else if (!existing) {
        result = { alertKey: alert.alertKey, disposition: 'ignored_orphan' };
      } else {
        result = { alertKey: alert.alertKey, disposition: 'duplicate', incidentId: existing.id, status: existing.status };
        if (alert.status === 'firing' && existing.status !== 'closed') {
          this.db.run('UPDATE incidents SET last_fired_at = max(last_fired_at, ?), updated_at = ? WHERE id = ?',
            alert.occurredAt, now(), existing.id);
        }
        if (alert.status === 'resolved' && !existing.pending_close && !['closed', 'closing'].includes(existing.status)) {
          this.db.run('UPDATE incidents SET pending_close = 1, resolved_at = ?, updated_at = ? WHERE id = ?',
            alert.occurredAt, now(), existing.id);
          this.db.run(`UPDATE incident_turns SET status = 'cancelled', finished_at = ?
            WHERE incident_id = ? AND kind = 'followup' AND status = 'queued'`, now(), existing.id);
          // An initial turn admitted in the same event batch is still owed its first investigation.
          if (!existing.active_turn_id && !['investigating', 'failed'].includes(existing.status)) this.beginClose(existing.id);
          result.disposition = 'accepted';
          result.status = this.db.incident(existing.id)!.status;
        }
      }
      this.db.run(`INSERT INTO incident_events(id, incident_id, alert_key, source, event_type, payload_json,
        disposition, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, newId('event'), result.incidentId ?? null,
      alert.alertKey, alert.source, alert.status, JSON.stringify(alert.payload), result.disposition, now());
      return result;
    });
    if (receipt.incidentId) {
      const event = receipt.disposition === 'accepted' && alert.status === 'firing' ? 'incident.created' : 'incident.updated';
      this.emit(event, { incidentId: receipt.incidentId });
      this.kick(receipt.incidentId);
    }
    return receipt;
  }

  takeover(id: string, operator: string) {
    const updated = this.db.transaction(() => {
      const incident = this.requireIncident(id);
      if (incident.pending_close || !['diagnosed', 'awaiting_handover', 'taken_over'].includes(incident.status)) {
        throw new HttpError(409, 'Incident cannot be taken over in its current state');
      }
      this.db.run("UPDATE incidents SET status = 'taken_over', assignee = ?, updated_at = ? WHERE id = ?", operator, now(), id);
      return this.db.incident(id)!;
    });
    this.emit('incident.updated', { incidentId: id });
    return updated;
  }

  followup(id: string, operator: string, message: string) {
    const turn = this.db.transaction(() => {
      const incident = this.requireIncident(id);
      if (incident.status !== 'taken_over' || incident.pending_close) throw new HttpError(409, 'Incident is unavailable for followups');
      const queued = this.db.enqueue(id, 'followup', operator, followupPrompt(operator, message));
      this.db.run('UPDATE incidents SET updated_at = ? WHERE id = ?', now(), id);
      return queued;
    });
    this.emit('incident.updated', { incidentId: id });
    this.kick(id);
    return turn;
  }

  recover() {
    const incidents = this.db.all<{ id: string }>(`SELECT DISTINCT i.id FROM incidents i
      LEFT JOIN incident_turns t ON t.incident_id = i.id AND t.status IN ('queued', 'running')
      WHERE i.status NOT IN ('closed', 'failed') AND
      (i.status IN ('investigating', 'taken_over', 'closing') OR i.pending_close = 1 OR t.id IS NOT NULL)`);
    for (const { id } of incidents) this.kick(id);
  }

  stop() { this.stopping = true; }
  async idle() {
    while (this.workers.size) await Promise.all(this.workers.values());
  }

  private requireIncident(id: string) {
    const incident = this.db.incident(id);
    if (!incident) throw new HttpError(404, 'Incident not found');
    return incident;
  }

  private beginClose(id: string) {
    this.db.run("UPDATE incidents SET status = 'closing', updated_at = ? WHERE id = ?", now(), id);
    if (!this.db.one("SELECT 1 FROM incident_turns WHERE incident_id = ? AND kind = 'close_summary'", id)) {
      this.db.enqueue(id, 'close_summary', 'system', closePrompt(this.requireIncident(id)));
    }
  }

  private kick(id: string) {
    if (this.stopping) return;
    if (this.workers.has(id)) {
      this.wakeRequested.add(id);
      return;
    }
    const work = Promise.resolve().then(() => this.drain(id)).catch(error => {
      console.error(JSON.stringify({ event: 'coordinator_error', incidentId: id, error: this.sanitize(error) }));
      process.exitCode = 1;
    }).finally(() => {
      this.workers.delete(id);
      if (this.wakeRequested.delete(id)) this.kick(id);
    });
    this.workers.set(id, work);
  }

  private claim(id: string) {
    return this.db.transaction(() => {
      const incident = this.requireIncident(id);
      if (incident.status === 'closed' || incident.status === 'failed') return;
      if (incident.active_turn_id) return this.db.turn(incident.active_turn_id);
      let next = this.db.one<Turn>(`SELECT * FROM incident_turns WHERE incident_id = ?
        AND status = 'queued' ORDER BY seq LIMIT 1`, id);
      if (incident.pending_close && next?.kind !== 'initial') {
        this.beginClose(id);
        next = this.db.one<Turn>(`SELECT * FROM incident_turns WHERE incident_id = ?
          AND kind = 'close_summary' AND status = 'queued'`, id);
      }
      if (!next) return;
      const stamp = now();
      this.db.run("UPDATE incident_turns SET status = 'running', started_at = ? WHERE id = ?", stamp, next.id);
      this.db.run('UPDATE incidents SET active_turn_id = ?, updated_at = ? WHERE id = ?', next.id, stamp, id);
      return this.db.turn(next.id);
    });
  }

  private async drain(id: string) {
    while (!this.stopping) {
      const turn = this.claim(id);
      if (!turn) return;
      this.emit('turn.started', { incidentId: id, turnId: turn.id, seq: turn.seq });
      try {
        const result = await this.execute(this.requireIncident(id), turn);
        if (this.stopping) return;
        this.finish(turn, result);
      } catch (error) {
        if (this.stopping) return;
        const message = this.sanitize(error);
        this.db.transaction(() => {
          this.db.run("UPDATE incident_turns SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", message, now(), turn.id);
          this.db.run(`UPDATE incident_turns SET status = 'cancelled', finished_at = ?
            WHERE incident_id = ? AND status = 'queued'`, now(), id);
          this.db.run("UPDATE incidents SET status = 'failed', active_turn_id = NULL, error = ?, updated_at = ? WHERE id = ?",
            message, now(), id);
        });
      }
      const payload = { incidentId: id, turnId: turn.id, seq: turn.seq };
      this.emit('turn.completed', payload);
      this.emit('incident.updated', payload);
      if (this.requireIncident(id).status === 'closed') this.emit('incident.closed', payload);
    }
  }

  private async execute(incident: Incident, turn: Turn) {
    const { harness } = this.runtime;
    const conversation = incident.conversation_id
      ? await harness.conversation(incident.conversation_id, context)
      : await this.runtime.createConversation();
    if (!conversation) throw new Error('Saved Pi conversation is missing');
    if (!incident.conversation_id) {
      this.db.run('UPDATE incidents SET conversation_id = ? WHERE id = ?', conversation.id, incident.id);
    }
    const submission = turn.submission_id
      ? await harness.submission(turn.submission_id, context)
      : await conversation.submit({ type: 'input', requestId: turn.request_id, content: turn.prompt }, context);
    if (!submission) throw new Error('Saved Pi submission is missing');
    if (!turn.submission_id) {
      await this.hold('submission-before-link', { incidentId: incident.id,
        conversationId: conversation.id, requestId: turn.request_id, submissionId: submission.id });
      this.db.run('UPDATE incident_turns SET submission_id = ? WHERE id = ?', submission.id, turn.id);
    }
    const result = await submission.wait(context);
    if (result.status !== 'done' || result.type !== 'input') {
      throw new Error('Pi submission ' + result.status + ('reason' in result ? ': ' + result.reason : '') +
        ('detail' in result && result.detail ? ': ' + JSON.stringify(result.detail) : ''));
    }
    return readTurn(conversation, result.entry, result.answer);
  }

  private finish(turn: Turn, result: TurnResult) {
    this.db.transaction(() => {
      const incident = this.requireIncident(turn.incident_id);
      const assessment = assessmentFrom(result.trace);
      const live = hasLiveEvidence(result.trace, incident.host) || (turn.kind !== 'initial' &&
        this.db.turns(incident.id).some(previous => previous.status === 'done' &&
          hasLiveEvidence(JSON.parse(previous.tool_trace_json) as ToolTrace[], incident.host)));
      let final = assessment;
      let response = result.response;
      let state = incident.status;
      let reason = incident.handover_reason;
      const stamp = now();
      if (!live) {
        final = { outcome: 'needs_handover', rootCauseCategory: 'unknown', rootCauseSummary: missingLiveEvidence,
          currentEvidence: [], historicalReferences: assessment?.historicalReferences ?? [],
          missingEvidence: [missingLiveEvidence], nextStepsForHuman: [], handoverReason: missingLiveEvidence };
        response = turn.kind === 'close_summary'
          ? '平台已确认告警恢复。' + missingLiveEvidence + '，根因未确定。'
          : missingLiveEvidence + '，暂无法确认根因。请值班员补充采证。';
      }
      if (turn.kind === 'initial') {
        if (final?.outcome !== 'diagnosed') {
          const gap = '缺少结构化评估';
          reason = final ? final.handoverReason || final.missingEvidence.join('；') : gap;
          if (!final) {
            final = { outcome: 'needs_handover', rootCauseCategory: 'unknown', rootCauseSummary: gap,
              currentEvidence: [], historicalReferences: [],
              missingEvidence: [gap], nextStepsForHuman: [], handoverReason: gap };
          }
          state = 'awaiting_handover';
        } else state = 'diagnosed';
      }
      this.db.run(`UPDATE incident_turns SET status = 'done', response_text = ?, assessment_json = ?,
        tool_trace_json = ?, finished_at = ? WHERE id = ?`, response, final ? JSON.stringify(final) : null,
      JSON.stringify(result.trace), stamp, turn.id);
      this.db.run(`UPDATE incidents SET status = ?, handover_reason = ?, active_turn_id = NULL, updated_at = ?,
        latest_assessment_json = coalesce(?, latest_assessment_json) WHERE id = ?`,
      state, reason, stamp, turn.kind !== 'close_summary' && final ? JSON.stringify(final) : null, incident.id);

      if (turn.kind === 'close_summary') {
        const previous = incident.latest_assessment_json
          ? JSON.parse(incident.latest_assessment_json) as AssessmentPayload : undefined;
        const record = final ?? previous;
        const archive = final?.archive;
        this.db.addKnowledge({ id: newId('knowledge'), incident_id: incident.id, alert_type: incident.alert_type,
          host: incident.host, host_role: incident.host_role, root_cause_category: record?.rootCauseCategory ?? 'unknown',
          root_cause_summary: record?.rootCauseSummary ?? '证据不足，根因未确定',
          evidence_highlights: (record?.currentEvidence ?? []).join('\n'),
          resolution_notes: archive?.resolutionNotes ?? record?.nextStepsForHuman.join('\n') ?? '',
          was_transient: archive?.wasTransient ? 1 : 0, tags: archive?.tags.join(' ') ?? '', closed_at: stamp });
        this.db.run("UPDATE incidents SET status = 'closed', final_summary = ?, closed_at = ? WHERE id = ?",
          response, stamp, incident.id);
      } else if (incident.pending_close) this.beginClose(incident.id);
    });
  }
}
