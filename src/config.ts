import { resolve } from 'node:path';

export function loadConfig(env = process.env) {
  const baseUrl = new URL(env.ANTHROPIC_BASE_URL ?? 'http://127.0.0.1:3425');
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password ||
      baseUrl.search || baseUrl.hash) throw new Error('Invalid ANTHROPIC_BASE_URL');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname);
  const model = env.ANTHROPIC_MODEL ?? (local ? 'codex/gpt-6-luna' : undefined);
  const apiKey = env.ANTHROPIC_API_KEY || undefined;
  const authToken = env.ANTHROPIC_AUTH_TOKEN || undefined;
  if (!model || (!local && !apiKey && !authToken)) {
    throw new Error('Set ANTHROPIC_MODEL and credentials for the remote gateway');
  }
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  const executor = env.ONCALL_EXECUTOR ?? 'sandbox';
  if (executor !== 'sandbox' && executor !== 'ssh') throw new Error('Invalid ONCALL_EXECUTOR');
  return { baseUrl: baseUrl.href.replace(/\/$/, ''), model, apiKey, authToken, port, executor,
    dataDir: resolve(env.ONCALL_DATA_DIR ?? '.data/mvp'), holdAt: env.ONCALL_HOLD_AT };
}

export type Config = ReturnType<typeof loadConfig>;
