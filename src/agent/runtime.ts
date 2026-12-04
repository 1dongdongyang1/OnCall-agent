import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import type { Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { AssistantEntry, createRegistry, defineExtension, Harness, ToolResultEntry,
  type Conversation, type Cursor, type EntryId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { Config } from '../config.ts';
import type { ToolTrace } from '../db/types.ts';
import { instructions } from './prompts.ts';
import type { createTools } from './tools.ts';

export { context };

export async function openRuntime(config: Config, tools: ReturnType<typeof createTools>) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'oncall', tools }));
  const provider = anthropicProvider();
  const catalogModel = provider.getModels().find(({ id }) => id === config.model);
  const model: Model<'anthropic-messages'> = {
    id: config.model, name: config.model, provider: provider.id, api: 'anthropic-messages', input: ['text'],
    reasoning: false, contextWindow: 32_768, maxTokens: 3072,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...catalogModel, baseUrl: config.baseUrl,
  };
  const models = createModels({ authContext: {
    async env(key) {
      if (key === 'ANTHROPIC_AUTH_TOKEN') return config.authToken ?? (config.apiKey ? undefined : 'local');
      if (key === 'ANTHROPIC_API_KEY') return config.apiKey;
    },
    async fileExists() { return false; },
  } });
  const configuredProvider: typeof provider = {
    ...provider, baseUrl: config.baseUrl, getModels: () => [model], getAllModels: () => [model],
    streamSimple: (selected, transcript, options) => provider.streamSimple(selected, transcript, {
      ...options, maxTokens: Math.min(options?.maxTokens ?? 3072, 3072),
    }),
  };
  models.setProvider(configuredProvider);
  const harness = await Harness.open(await openNodeSqliteStorage(join(config.dataDir, 'pi.sqlite')), {
    models, registry, settings: { retry: { maxRetries: 2 } },
  }, context);
  harness.resume();
  return { harness, createConversation: () => harness.createConversation({
    ownership: { kind: 'ownerless' }, agent: { model: { provider: provider.id, modelId: model.id },
      instructions, tools, maxTurns: 12 },
  }, context) };
}

export type Runtime = Awaited<ReturnType<typeof openRuntime>>;

export async function readTurn(conversation: Conversation, entryId: EntryId, answerId: EntryId) {
  const answer = await conversation.commit(tx => tx.entry(AssistantEntry, answerId), context);
  const message = answer?.model?.[0];
  const response = message?.role === 'assistant'
    ? message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim() : '';
  const trace: ToolTrace[] = [];
  const calls = new Map<string, unknown>();
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: 'ascending', minEntryId: entryId, maxEntryId: answerId },
      200, cursor, context);
    for (const entry of page.items) {
      const part = entry.model?.[0];
      if (AssistantEntry.is(entry) && part?.role === 'assistant') {
        for (const content of part.content) if (content.type === 'toolCall') calls.set(content.id, content.arguments);
      }
      if (!ToolResultEntry.is(entry) || part?.role !== 'toolResult') continue;
      const raw = part.content.find(content => content.type === 'text')?.text ?? '';
      let result: unknown = raw;
      try { result = JSON.parse(raw); } catch { /* Tool errors and truncations may be plain text. */ }
      trace.push({ toolName: part.toolName, toolCallId: part.toolCallId,
        arguments: calls.get(part.toolCallId) ?? null, result, isError: part.isError });
    }
    cursor = page.next;
  } while (cursor);
  if (!response) throw new Error('Model did not produce a final report');
  return { response, trace };
}
