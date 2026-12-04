import { defineTool } from '@earendil-works/pi-durable';
import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { AppDb } from '../db/app-db.ts';
import type { Incident, ToolTrace } from '../db/types.ts';
import type { HostExecutor } from '../executor/types.ts';

const host = str({ minLength: 1, maxLength: 253 });
const shortText = str({ minLength: 1, maxLength: 500 });
const notes = arr(shortText, { maxItems: 12 });

const evidenceFields = new Map([
  ['inspect_disk_usage', 'mounts'], ['inspect_large_paths', 'entries'],
  ['inspect_deleted_open_files', 'files'], ['inspect_service_logs', 'lines'],
]);

export function hasLiveEvidence(trace: ToolTrace[], host: string) {
  return trace.some(item => {
    const field = evidenceFields.get(item.toolName);
    if (!field || item.isError || (item.arguments as { host?: string } | null)?.host !== host ||
      !item.result || typeof item.result !== 'object') return false;
    const result = item.result as Record<string, unknown>;
    // Existing log results identify the host through the validated tool argument.
    const matchesHost = result.host === host || (field === 'lines' && result.host === undefined);
    const rows = result[field];
    return matchesHost && !result.accessDenied && Array.isArray(rows) && rows.length > 0;
  });
}

export function createTools(db: AppDb, executor: HostExecutor, hold: (point: string, info: object) => Promise<void>) {
  const output = (result: unknown) => ({ output: [{ type: 'text' as const, text: JSON.stringify(result) }] });
  function scope(conversationId: number, target?: string) {
    const incident = db.one<Incident>('SELECT * FROM incidents WHERE conversation_id = ?', conversationId);
    if (!incident) throw new Error('No incident linked to this conversation');
    if (target !== undefined && target !== incident.host) throw new Error('Target must match the incident host');
    if (target !== undefined && incident.status === 'closing') throw new Error('Live collection is disabled during close_summary');
  }

  return [
    defineTool({
      name: 'inspect_disk_usage', description: 'Measure mounted filesystem usage on the incident host.',
      parameters: obj({ host }), replay: 'safe',
      async execute(args, api) {
        scope(api.conversationId, args.host);
        const result = await executor.getDiskUsage(args.host);
        await hold('tool-before-commit', { toolName: 'inspect_disk_usage', callId: api.callId });
        return output(result);
      },
    }),
    defineTool({
      name: 'inspect_large_paths', description: 'Measure the largest paths under a specified mount on the incident host.',
      parameters: obj({ host, path: shortText, limit: opt(int({ minimum: 1, maximum: 100 })) }), replay: 'safe',
      async execute(args, api) {
        scope(api.conversationId, args.host);
        return output(await executor.listLargePaths(args.host, args.path, args.limit));
      },
    }),
    defineTool({
      name: 'inspect_deleted_open_files', description: 'List deleted files whose handles still occupy space on the incident host.',
      parameters: obj({ host }), replay: 'safe',
      async execute(args, api) {
        scope(api.conversationId, args.host);
        return output(await executor.listDeletedOpenFiles(args.host));
      },
    }),
    defineTool({
      name: 'inspect_service_logs', description: 'Read recent logs of a named service on the incident host.',
      parameters: obj({ host, service: shortText, lines: opt(int({ minimum: 1, maximum: 200 })) }), replay: 'safe',
      async execute(args, api) {
        scope(api.conversationId, args.host);
        return output({ ...await executor.inspectServiceLogs(args.host, args.service, args.lines), host: args.host });
      },
    }),
    defineTool({
      name: 'search_past_incidents', description: 'Find similar historical incidents. These results are never live evidence.',
      parameters: obj({ query: shortText, alertType: opt(shortText), hostRole: opt(shortText),
        limit: opt(int({ minimum: 1, maximum: 20 })) }), replay: 'safe',
      async execute({ query, alertType, hostRole, limit = 5 }) {
        return output({ note: '历史参考线索，禁止替代本次主机现场实测',
          items: db.knowledge({ q: query, alertType, hostRole, limit }) });
      },
    }),
    defineTool({
      name: 'record_assessment', description: 'Return the structured assessment for this turn. Pass archive only for the final close summary.',
      parameters: obj({
        outcome: oneOf(['diagnosed', 'needs_handover']), rootCauseCategory: shortText, rootCauseSummary: shortText,
        currentEvidence: notes, historicalReferences: arr(obj({ incidentId: shortText, host, relevance: shortText }), { maxItems: 10 }),
        missingEvidence: notes, nextStepsForHuman: notes, handoverReason: opt(shortText),
        archive: opt(obj({ wasTransient: bool(), tags: notes, resolutionNotes: shortText })),
      }), replay: 'safe',
      async execute(args, api) {
        scope(api.conversationId);
        if (args.outcome === 'needs_handover' && !args.missingEvidence.some(item => item.trim())) {
          throw new Error('needs_handover requires missingEvidence');
        }
        return output(args);
      },
    }),
  ];
}
