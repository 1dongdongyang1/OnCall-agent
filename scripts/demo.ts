import { randomUUID } from 'node:crypto';

const [host = 'web-01', action = 'fire', id] = process.argv.slice(2);
if (!['fire', 'resolve', 'mutate_recover'].includes(action)) {
  throw new Error('Usage: npm run demo -- <host> <fire|resolve|mutate_recover> [alertId]');
}
const port = Number(process.env.PORT ?? 8787);
const url = new URL('/api/sandbox/scenarios/' + encodeURIComponent(host) + '/trigger', 'http://127.0.0.1:' + port);
const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action, alertId: id ?? (action === 'fire' ? 'demo:' + host + ':' + randomUUID() : undefined) }) });
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) process.exitCode = 1;
