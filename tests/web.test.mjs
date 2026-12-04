import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8').match(/<script>([\s\S]+)<\/script>/)[1];
const expose = `globalThis.app = { state, loadIncidents, loadIncidentDetail, selectIncident, renderDetail,
  loadKnowledge, connectSse, handleFollowupSubmit, handleTakeover, handleSandboxTrigger, renderIncidentList };`;
const script = source.replace(/bindEvents\(\);\s*loadHealth\(\);\s*loadIncidents\(\);\s*connectSse\(\);/, expose);

const details = (id, fields = {}) => ({ incident: {
  id, status: 'taken_over', pending_close: 0, host: 'web-01', title: id, ...fields,
}, turns: [], events: [] });
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const submit = () => ({ preventDefault() {} });

function consoleApp(fetch = async () => response({ items: [] })) {
  const nodes = new Map();
  const handlers = new Map();
  const timers = new Map();
  const messages = [];
  let timerId = 0;
  let eventSource;
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', textContent: '', style: {}, innerHTML: '',
      appendChild: child => messages.push(child.textContent),
      querySelectorAll: () => [],
    });
    return nodes.get(id);
  }
  const transient = new Set(['followupForm', 'followupTextarea', 'sendFollowupBtn', 'composerOperatorName']);
  const document = {
    activeElement: null,
    getElementById: id => transient.has(id) ? nodes.get(id) ?? null : node(id),
    createElement: () => ({}),
  };
  // Model the lifecycle of composer nodes when the application replaces its markup.
  Object.defineProperty(node('composerBar'), 'innerHTML', {
    get() { return this.html ?? ''; },
    set(html) {
      this.html = html;
      if (document.activeElement === nodes.get('followupTextarea')) document.activeElement = null;
      for (const id of transient) nodes.delete(id);
      const id = html.match(/data-incident-id="([^"]+)"/)?.[1];
      if (!id) return;
      node('followupForm').getAttribute = () => id;
      node('followupTextarea').value = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)[1];
      node('sendFollowupBtn').disabled = /id="sendFollowupBtn" disabled/.test(html);
    },
  });
  const env = {
    document, fetch, URLSearchParams,
    EventSource: class {
      constructor() { eventSource = this; }
      addEventListener(name, listener) { handlers.set(name, listener); }
    },
    setTimeout(fn, delay) {
      if (delay === 120) timers.set(++timerId, fn);
      return timerId;
    },
    clearTimeout: id => timers.delete(id),
  };
  runInNewContext(script, env);
  return {
    ...env.app, node, document, messages,
    display(data) {
      env.app.state.selectedId = data.incident.id;
      env.app.state.detail = data;
      env.app.renderDetail();
    },
    sseOpen() { eventSource.onopen(); },
    sseEvent(incidentId) { handlers.get('incident.updated')({ data: JSON.stringify({ incidentId }) }); },
    async refresh() {
      for (const timer of timers.values()) timer();
      timers.clear();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('the latest list filter wins when older HTTP responses arrive last', async () => {
  const pending = Promise.withResolvers();
  const app = consoleApp(async url => url.endsWith('closed') ? response({ items: [{ id: 'closed' }] }) : pending.promise);
  app.state.selectedId = 'selected';
  const oldLoad = app.loadIncidents();
  app.state.statusFilter = 'closed';
  await app.loadIncidents();
  pending.resolve(response({ items: [{ id: 'stale' }] }));
  await oldLoad;
  assert.equal(app.state.incidents[0].id, 'closed');
});

test('the latest knowledge search survives an older request failure', async () => {
  const pending = Promise.withResolvers();
  const app = consoleApp(async url => url.includes('q=new') ? response({ items: [{ root_cause_summary: 'new result' }] }) : pending.promise);
  app.node('kbQuery').value = 'old';
  const oldLoad = app.loadKnowledge();
  app.node('kbQuery').value = 'new';
  await app.loadKnowledge();
  pending.resolve(response({ error: 'old request failed' }, 500));
  await oldLoad;
  assert.match(app.node('knowledgeList').innerHTML, /new result/);
});

test('initial SSE connection and reconnection both reconcile snapshots', async () => {
  const requests = [];
  const app = consoleApp(async url => {
    requests.push(url);
    return response(url.endsWith('/active') ? details('active') : { items: [] });
  });
  app.display(details('active'));
  app.connectSse();
  for (let cycle = 0; cycle < 2; cycle++) {
    app.sseOpen();
    await app.refresh();
    assert.deepEqual(requests.splice(0), ['/api/incidents', '/api/incidents/active']);
  }
});

test('a selected SSE update survives later unrelated events and preserves focused input', async () => {
  const app = consoleApp(async url => response(url.endsWith('/active') ? details('active', { title: 'refreshed' }) : { items: [] }));
  app.display(details('active'));
  const textarea = app.node('followupTextarea');
  app.document.activeElement = textarea;
  textarea.value = 'draft text';
  app.connectSse();
  app.sseEvent('active');
  app.sseEvent('another');
  await app.refresh();
  assert.match(app.node('detailContent').innerHTML, /refreshed/);
  assert.equal(app.node('followupTextarea'), textarea);
  assert.equal(app.document.activeElement, textarea);
  assert.equal(textarea.value, 'draft text');
});

test('switching incidents disarms the old composer and does not copy its draft', async () => {
  const pending = Promise.withResolvers();
  const app = consoleApp(async () => pending.promise);
  app.display(details('first'));
  app.node('followupTextarea').value = 'draft for first';
  app.selectIncident('second');
  assert.equal(app.document.getElementById('followupForm'), null);
  assert.doesNotMatch(app.node('detailContent').innerHTML, /<h1[^>]+>first</);
  pending.resolve(response(details('second')));
  await app.refresh();
  assert.equal(app.node('followupTextarea').value, '');
  assert.equal(app.state.drafts.get('first'), 'draft for first');
});

test('followup success after switching incidents preserves the other draft', async () => {
  const pending = Promise.withResolvers();
  const app = consoleApp(async (url, options) => {
    if (options.method === 'POST') return pending.promise;
    return response(details('second'));
  });
  app.display(details('first'));
  app.node('followupTextarea').value = 'sent text';
  const sending = app.handleFollowupSubmit(submit());
  app.display(details('second'));
  app.node('followupTextarea').value = 'second draft';
  pending.resolve(response({}, 202));
  await sending;
  assert.equal(app.node('followupTextarea').value, 'second draft');
  assert.equal(app.state.drafts.get('first'), '');
});

test('followup success preserves edits typed while submitting', async () => {
  const pending = Promise.withResolvers();
  const app = consoleApp(async (_url, options) => options.method === 'POST' ? pending.promise : response(details('first')));
  app.display(details('first'));
  app.node('followupTextarea').value = 'sent text';
  const sending = app.handleFollowupSubmit(submit());
  app.node('followupTextarea').value = 'next question';
  pending.resolve(response({}, 202));
  await sending;
  assert.equal(app.node('followupTextarea').value, 'next question');
});

test('followup and takeover conflicts refresh state and disable pending-close actions', async t => {
  for (const action of ['followup', 'takeover']) {
    await t.test(action, async () => {
      const app = consoleApp(async (url, options) => {
        if (options.method === 'POST') return response({ error: 'already resolving' }, 409);
        return response(url === '/api/incidents' ? { items: [] } : details('first', { pending_close: 1 }));
      });
      app.display(details('first'));
      app.node('followupTextarea').value = 'draft';
      if (action === 'followup') await app.handleFollowupSubmit(submit());
      else await app.handleTakeover();
      assert.match(app.messages.join(' '), /already resolving/);
      assert.equal(app.state.detail.incident.pending_close, 1);
      assert.equal(app.document.getElementById('followupForm'), null);
      assert.doesNotMatch(app.node('detailContent').innerHTML, /id="takeoverBtn"/);
      assert.equal(app.state.drafts.get('first'), 'draft');
    });
  }
});

test('malformed serialized data cannot blank the incident detail', async t => {
  const cases = [
    ['null historical reference', { latest_assessment_json: '{"historicalReferences":[null],"rootCauseSummary":"visible"}' }, null],
    ['null tool item', {}, '[null,{"toolName":"inspect_service_logs"}]'],
    ['non-object metrics', { metrics_json: '"bogus metric"' }, null],
  ];
  for (const [name, fields, trace] of cases) {
    await t.test(name, () => {
      const app = consoleApp();
      const data = details('first', fields);
      if (trace) data.turns.push({ id: 't1', tool_trace_json: trace });
      assert.doesNotThrow(() => app.display(data));
      assert.match(app.node('detailContent').innerHTML, /first/);
      assert.doesNotMatch(app.node('detailContent').innerHTML, /<span class="k">0:<\/span>/);
    });
  }
});

test('a failed incident records platform recovery without promising automatic closure', () => {
  const app = consoleApp();
  app.display(details('first', { status: 'failed', pending_close: 1, resolved_at: '2026-12-04T18:00:00Z' }));
  assert.match(app.node('detailContent').innerHTML, /平台已确认恢复/);
  assert.doesNotMatch(app.node('detailContent').innerHTML, /自动输出复盘总结并关单/);
  assert.match(app.node('composerBar').innerHTML, /失败状态/);
});

test('a cancelled question does not falsely claim platform recovery after a failed turn', () => {
  const app = consoleApp();
  const data = details('first', { status: 'failed', resolved_at: null });
  data.turns.push({ id: 't1', kind: 'followup', status: 'cancelled' });
  app.display(data);
  assert.match(app.node('detailContent').innerHTML, /已取消/);
  assert.doesNotMatch(app.node('detailContent').innerHTML, /因告警恢复/);
});

test('a sandbox resolve with no matching incident is reported as ignored', async () => {
  const app = consoleApp(async (_url, options) => response(options.method === 'POST' ? { ignored: true } : { items: [] }));
  app.node('scenarioHost').value = 'cache-04';
  await app.handleSandboxTrigger('resolve');
  assert.match(app.messages.join(' '), /未找到/);
  assert.doesNotMatch(app.messages.join(' '), /成功/);
});

test('incident fields, tool output, reports, errors, and knowledge summaries escape markup', async () => {
  const text = '<sample title="example">';
  const app = consoleApp(async () => response({ items: [{ root_cause_summary: text }] }));
  const data = details('first', { title: text, host: text, metrics_json: '{', error: text, final_summary: text });
  data.turns.push({ id: 't1', tool_trace_json: JSON.stringify([{ result: text }]) });
  app.display(data);
  app.state.incidents = [data.incident];
  app.renderIncidentList();
  await app.loadKnowledge();
  for (const id of ['incidentList', 'detailContent', 'knowledgeList']) {
    assert.doesNotMatch(app.node(id).innerHTML, /<sample/);
    assert.match(app.node(id).innerHTML, /&lt;sample/);
  }
});
