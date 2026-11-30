// End-to-end test of cloud workers against tests/mock-routine-api.mjs (no real cloud, no AI usage).
// Codaly must run with RELAY_CLOUD_API=http://127.0.0.1:4799 for this test.
import { backupCloudSettings, api, state, sleep, waitFor, check, finish, BASE, sandbox } from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';
const SB = await sandbox();

const before = (await state()).cloud;
const restoreCloud = backupCloudSettings();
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
  check('no cloud worker sits in the flow until one is needed', !s1.agents.some((a) => a.kind === 'cloud' && !a.archived));

  // connection test
  const { task } = await api('/api/cloud/test', {});
  const tt = await waitFor(async () => (await state()).tasks.find((t) => t.id === task && ['done', 'failed'].includes(t.status)), 60000);
  check('connection test round trip', tt?.status === 'done' && /connected/.test(tt.result), tt?.result);
  check('test result recorded for the wizard', (await state()).cloud.lastTest?.ok === true);
  check('the temporary test worker retired itself', !!(await waitFor(async () => !(await state()).agents.some((a) => a.kind === 'cloud' && !a.archived), 15000)));

  // a real-shaped job with progress, a question and a file
  // a cloud worker is created on demand, like the Chief would
  const cw = (await api('/api/agents', { name: 'CSV job', role: 'Mock cloud job', computer: 'cloud', parent_id: SB.chief, task: 'Build me a small CSV report (mock).' })).agent;
  check('creating a cloud worker on demand works', cw?.kind === 'cloud');
  const job = await waitFor(async () => (await state()).tasks.find((t) => t.agent_id === cw.id)?.id, 10000);
  const q = await waitFor(async () => (await state()).approvals.find((a) => a.agent_id === cw.id), 60000);
  check('cloud worker asked a question in Codaly', !!q && /appendix/.test(q.input.question));
  const mid = (await state()).agents.find((a) => a.id === cw.id);
  check('cloud worker shows as needing you', mid.status === 'waiting');
  await api(`/api/approvals/${q.id}`, { decision: 'answer', answer: 'Yes, include it' });
  const done = await waitFor(async () => (await state()).tasks.find((t) => t.id === job && ['done', 'failed'].includes(t.status)), 90000);
  check('result arrived with the user\'s answer', done?.status === 'done' && /Yes, include it/.test(done.result), done?.result);
  const evs = await (await fetch(`${BASE}/api/agents/${cw.id}/events`)).json();
  const rel = evs.find((e) => e.kind === 'files')?.data.files.find((f) => f.name === 'report.csv')?.rel;
  const m = rel?.match(/cloud\/(cj_[0-9a-f]+)\//);
  const file = rel && path.join(ROOT, 'workspaces', '_shared', rel);
  check('attached file saved to the shared folder', !!file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('alpha,1'));
  const ev = await (await fetch(`${BASE}/api/agents/${cw.id}/events`)).json();
  check('progress showed up in the chat', ev.some((e) => e.kind === 'tool' && /Crunching/.test(e.data.detail)));
  check('session link recorded', ev.some((e) => e.kind === 'cloud' && /claude\.ai\/code\/session_mock/.test(e.data.url)));
  check('file card announced in chat', ev.some((e) => e.kind === 'files' && e.data.files.some((f) => f.name === 'report.csv')));
  check('cloud worker retired itself after the job', !!(await waitFor(async () => (await state()).agents.find((a) => a.id === cw.id)?.archived, 15000)));

  // replay protection: the finished job's endpoints are closed
  if (m) { const r = await fetch(`http://127.0.0.1:4790/j/${m[1]}/${'0'.repeat(48)}/progress`, { method: 'POST', body: '{}' }); check('wrong secret is rejected', r.status === 404); }
  if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
} catch (e) { console.log('ERROR', e.message); }
finally {
  // restore previous state (disconnect if it wasn't connected before)
  if (!before?.enabled) await api('/api/cloud/config', null, 'DELETE'); // removes any test workers
  await restoreCloud(); // put the real routine, token and inbox back exactly as they were
  const s = await state();
  check('cleanup: cloud workers removed when disconnected', before?.enabled || !s.agents.some((a) => a.kind === 'cloud' && !a.archived));
}
await SB.cleanup();
finish();
