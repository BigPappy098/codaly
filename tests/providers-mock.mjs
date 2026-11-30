// Providers end-to-end against tests/mock-gateway.mjs (no API keys, no AI usage).
// Checks that a "local" model is wired through Claude Code correctly: address, token, model name, no Claude-only extras.
import { api, state, waitFor, check, finish, db as openDb, sandbox } from './lib.mjs';
const SB = await sandbox();
const d = openDb(); const backup = ['providers', 'provider_secrets'].map((k) => [k, d.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v]);
const seen = async () => (await fetch('http://127.0.0.1:4798/__seen')).json();
try {
  // set up a local provider pointing at the mock
  const st = await api('/api/providers', { local: { enabled: true, kind: 'custom', baseUrl: 'http://127.0.0.1:4798', contextTokens: 32000, models: ['mock-model'], token: 'test-local-token' } });
  check('local provider saved, token hidden', st.local.enabled && st.localToken === '…oken' && !JSON.stringify(await state()).includes('test-local-token'));
  const list = await (await fetch('http://127.0.0.1:4777/api/providers/local/models')).json();
  check('model picker lists the server\'s models', list.models?.some((m) => m.id === 'mock-model'), JSON.stringify(list).slice(0, 120));
  const cat = (await state()).catalog;
  check('catalog offers Claude + the local model', cat.some((m) => m.id === 'sonnet') && cat.some((m) => m.id === 'local:mock-model' && m.use === 'any'));
  await api('/api/providers', { local: { models: [{ id: 'mock-model', use: 'limited', note: 'only for quick summaries' }] } });
  const lim = (await state()).catalog.find((m) => m.id === 'local:mock-model');
  check('a model can be limited with a note for the Chief', lim?.use === 'limited' && lim.userNote === 'only for quick summaries', JSON.stringify(lim));
  await api('/api/providers', { local: { models: ['mock-model'] } }); // plain ids still accepted

  // the "Test" button: one real request through Claude Code
  const t = await api('/api/providers/test', { model: 'local:mock-model' });
  check('test connection succeeds through Claude Code', t.ok && /MOCK-GATEWAY-OK/.test(t.reply), JSON.stringify(t).slice(0, 200));

  // a real agent run on the local model
  const before = (await seen()).length;
  const a = (await api('/api/agents', { name: 'Local model agent', role: 'test', model: 'local:mock-model', computer: 'host', kind: 'oneoff', parent_id: SB.chief, task: 'Say hello.' })).agent;
  check('agent created on the local model', a.model === 'local:mock-model');
  const done = await waitFor(async () => (await state()).tasks.find((x) => x.agent_id === a.id && ['done', 'failed'].includes(x.status)), 90000);
  check('agent ran on the local model', done?.status === 'done' && /MOCK-GATEWAY-OK model=mock-model/.test(done.result), done?.result?.slice(0, 150));
  const reqs = (await seen()).slice(before);
  check('every request asked for the chosen model (no Claude model names leaked)', reqs.length > 0 && reqs.every((r) => r.model === 'mock-model'), [...new Set(reqs.map((r) => r.model))].join(','));
  check('sent the local token as Bearer, not an Anthropic key', reqs.every((r) => r.auth === 'Bearer test-local-token' && !r.xApiKey));
  check('no reasoning/effort sent to a non-Claude model', reqs.every((r) => !r.hasThinking));

  // an unavailable model is refused with the list of what exists
  const bad = await fetch('http://127.0.0.1:4777/api/agents', { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: JSON.stringify({ name: 'x', role: 'x', model: 'local:nope', parent_id: SB.chief }) });
  const badAgent = (await bad.json()).agent;
  check('unknown model falls back to the default for user-created agents', badAgent?.model !== 'local:nope');
  if (badAgent) await api(`/api/agents/${badAgent.id}`, null, 'DELETE');

  // a bad key format is rejected
  const r = await fetch('http://127.0.0.1:4777/api/providers', { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: JSON.stringify({ openrouter: { key: 'not-a-key' } }) });
  check('wrong OpenRouter key format rejected', r.status === 400);
} catch (e) { console.log('ERROR', e.message); }
finally {
  const w = openDb();
  for (const [k, v] of backup) { if (v) w.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v); else w.prepare('DELETE FROM kv WHERE k=?').run(k); }
  await SB.cleanup();
}
finish();
