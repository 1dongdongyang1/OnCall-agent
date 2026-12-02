import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export async function sendAlert(base: string, id: string, usedPercent = 94) {
  return fetch(`${base}/webhook/alerts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, kind: 'disk.high', usedPercent }),
    signal: AbortSignal.timeout(5000),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const id = process.argv[2] ?? `disk-${randomUUID()}`;
  const base = `http://127.0.0.1:${process.env.PORT ?? 8787}`;
  const response = await sendAlert(base, id, process.argv[3] === undefined ? 94 : Number(process.argv[3]));
  console.log(`HTTP ${response.status} ${await response.text()}`);
  if (response.ok) console.log(`${base}/alerts/${id}`);
  else process.exitCode = 1;
}
