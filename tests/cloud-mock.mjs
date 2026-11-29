// End-to-end test of cloud workers against tests/mock-routine-api.mjs (no real cloud, no AI usage).
// Relay must run with RELAY_CLOUD_API=http://127.0.0.1:4799 for this test.
import { api, state, sleep, waitFor, check, finish, BASE } from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

const before = (await state()).cloud;
try {
  // inbox health (local)
  const h = await (await fetch('http://127.0.0.1:4790/health')).json();
  check('inbox answers /health', h.service === 'relay-cloud-inbox');
  check('inbox hides everything else', (await fetch('http://127.0.0.1:4790/api/state')).status === 404);

  // bad input is rejected
  const bad = await fetch(BASE + '/api/cloud/config', { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: JSON.stringify({ routine: 'nope' }) });
  check('wizard rejects a bad routine ID', bad.status === 400);

  // configure (mock token, local inbox)
  const st = await api('/api/cloud/config', { routine: 'https://claude.ai/code/routines/trig_01MockRoutine', token: 'sk-ant-oat01-test-token', publicUrl: 'http://127.0.0.1:4790' });
  check('config saved and enabled', st.enabled && st.routineId === 'trig_01MockRoutine' && st.tokenHint === '…oken');
  check('token is never sent back to the browser', !JSON.stringify(await state()).includes('sk-ant-oat01-test-token'));
  const chk = await api('/api/cloud/check', { publicUrl: 'http://127.0.0.1:4790' });
  check('inbox check passes', chk.ok);
  const s1 = await state();
  check('a ☁ Cloud worker joined each workflow', s1.workflows.every((w) => s1.agents.some((a) => a.id === `cloud-${w.id}` && !a.archived)));

  // connection test
  const { task } = await api('/api/cloud/test', {});
  const tt = await waitFor(async () => (await state()).tasks.find((t) => t.id === task && ['done', 'failed'].includes(t.status)), 60000);
  check('connection test round trip', tt?.status === 'done' && /connected/.test(tt.result), tt?.result);
  check('test result recorded for the wizard', (await state()).cloud.lastTest?.ok === true);

  // a real-shaped job with progress, a question and a file
  const job = (await api('/api/agents/cloud-main/message', { text: 'Build me a small CSV report (mock).' })).task.id;
  const q = await waitFor(async () => (await state()).approvals.find((a) => a.agent_id === 'cloud-main'), 60000);
  check('cloud worker asked a question in Relay', !!q && /appendix/.test(q.input.question));
  const mid = (await state()).agents.find((a) => a.id === 'cloud-main');
  check('cloud worker shows as needing you', mid.status === 'waiting');
  await api(`/api/approvals/${q.id}`, { decision: 'answer', answer: 'Yes, include it' });
  const done = await waitFor(async () => (await state()).tasks.find((t) => t.id === job && ['done', 'failed'].includes(t.status)), 90000);
  check('result arrived with the user\'s answer', done?.status === 'done' && /Yes, include it/.test(done.result), done?.result);
  const m = done?.result.match(/cloud\/(cj_[0-9a-f]+)\/report\.csv/);
  const file = m && path.join(ROOT, 'workspaces', '_shared', 'cloud', m[1], 'report.csv');
  check('attached file saved to the shared folder', !!file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('alpha,1'));
  const ev = await (await fetch(`${BASE}/api/agents/cloud-main/events`)).json();
  check('progress showed up in the chat', ev.some((e) => e.kind === 'tool' && /Crunching/.test(e.data.detail)));
  check('session link recorded', ev.some((e) => e.kind === 'cloud' && /claude\.ai\/code\/session_mock/.test(e.data.url)));
  check('worker back to idle', (await state()).agents.find((a) => a.id === 'cloud-main').status === 'idle');

  // replay protection: the finished job's endpoints are closed
  if (m) { const r = await fetch(`http://127.0.0.1:4790/j/${m[1]}/${'0'.repeat(48)}/progress`, { method: 'POST', body: '{}' }); check('wrong secret is rejected', r.status === 404); }
  if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
} catch (e) { console.log('ERROR', e.message); }
finally {
  // restore previous state (disconnect if it wasn't connected before)
  await api('/api/cloud/config', { publicUrl: before?.publicUrl || '' }); // restore the real inbox address
  if (!before?.enabled) await api('/api/cloud/config', null, 'DELETE');
  const s = await state();
  check('cleanup: cloud workers removed when disconnected', before?.enabled || !s.agents.some((a) => a.kind === 'cloud' && !a.archived));
}
finish();
