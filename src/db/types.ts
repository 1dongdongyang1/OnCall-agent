import type { ConversationId, SubmissionId } from '@earendil-works/pi-durable';

export type IncidentStatus = 'investigating' | 'diagnosed' | 'awaiting_handover' |
  'taken_over' | 'closing' | 'closed' | 'failed';
export type TurnKind = 'initial' | 'followup' | 'close_summary';
export type TurnStatus = 'queued' | 'running' | 'done' | 'cancelled' | 'failed';
export type Disposition = 'accepted' | 'duplicate' | 'ignored_orphan';

export interface AlertEvent {
  alertKey: string;
  source: 'webhook' | 'alertmanager' | 'sandbox';
  status: 'firing' | 'resolved';
  alertType: string;
  host: string;
  hostRole: string;
  severity: string;
  title: string;
  metrics: Record<string, unknown>;
  occurredAt: string;
  payload: unknown;
}

export interface AssessmentPayload {
  outcome: 'diagnosed' | 'needs_handover';
  rootCauseCategory: string;
  rootCauseSummary: string;
  currentEvidence: string[];
  historicalReferences: { incidentId: string; host: string; relevance: string }[];
  missingEvidence: string[];
  nextStepsForHuman: string[];
  handoverReason?: string;
  archive?: { wasTransient: boolean; tags: string[]; resolutionNotes: string };
}

export interface ToolTrace {
  toolName: string;
  toolCallId: string;
  arguments: unknown;
  result: unknown;
  isError: boolean;
}

export interface Incident {
  id: string;
  alert_key: string;
  alert_type: string;
  host: string;
  host_role: string;
  severity: string;
  title: string;
  metrics_json: string;
  status: IncidentStatus;
  assignee: string | null;
  conversation_id: ConversationId | null;
  active_turn_id: string | null;
  pending_close: 0 | 1;
  latest_assessment_json: string | null;
  handover_reason: string | null;
  final_summary: string | null;
  error: string | null;
  fired_at: string;
  last_fired_at: string;
  resolved_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Turn {
  id: string;
  incident_id: string;
  seq: number;
  kind: TurnKind;
  actor: string;
  prompt: string;
  request_id: string;
  submission_id: SubmissionId | null;
  status: TurnStatus;
  response_text: string | null;
  assessment_json: string | null;
  tool_trace_json: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface KnowledgeRecord {
  id: string;
  incident_id: string;
  alert_type: string;
  host: string;
  host_role: string;
  root_cause_category: string;
  root_cause_summary: string;
  evidence_highlights: string;
  resolution_notes: string;
  was_transient: 0 | 1;
  tags: string;
  closed_at: string;
}
