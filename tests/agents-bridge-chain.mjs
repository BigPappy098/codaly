// Real agents (Haiku): workflow A asks workflow B (over a bridge); B's Chief hands it to a helper and ends its turn.
// A must receive B's REAL final answer (not an interim "working on it"), and the helper's file must reach A's chat.
import { api, state, waitFor, check, finish, BASE } from './lib.mjs';
const events = async (id) => (await fetch(`${BASE}/api/agents/${id}/events`)).json();
const A = (await api('/api/workflows', { name: 'Chain A', template_id: 'tpl-blank' })).workflow.id;
const B = (await api('/api/workflows', { name: 'Chain B', template_id: 'tpl-blank' })).workflow.id;
const cA = `chief-${A}`, cB = `chief-${B}`;
try {
  for (const c of [cA, cB]) await api(`/api/agents/${c}`, { model: 'haiku' }, 'PATCH');
  await api('/api/bridges', { a: A, b: B, mode: 'two-way' });
  const { task } = await api(`/api/agents/${cA}/message`, { text: `Bridge chain test. Use message_workflow to send workflow "${B}" exactly this task: "Create ONE one-off helper agent (model haiku, computer light). Delegate to it: write the text PINEAPPLE-42 into /shared/secret.md, call share_file on /shared/secret.md, then reply done. After delegating, end your turn. When the helper reports back, reply with the exact contents of the file." Then end your turn. When B's result arrives, reply with exactly what B said.` });
  const settled = await waitFor(async () => { const s = await state(); return s.tasks.find((t) => t.id === task.id && t.status === 'done') && !s.tasks.some((t) => ['queued', 'running', 'waiting'].includes(t.status)) ? s : null; }, 420000);
  check('everything settled (nothing stuck waiting)', !!settled);
  const s = settled || await state();
  const fromB = s.tasks.filter((t) => t.agent_id === cA && t.type === 'report' && t.from_id === cB);
  check('exactly one result came back over the bridge', fromB.length === 1, `${fromB.length} reports`);
  check("B's result is its real answer (contains the helper's word)", /PINEAPPLE-42/.test(fromB[0]?.body || ''), (fromB[0]?.body || '').slice(0, 160));
  const bTask = s.tasks.find((t) => t.agent_id === cB && t.type === 'task' && t.from_id === cA);
  check("B's task waited for its helper before finishing", !!bTask && bTask.status === 'done' && /PINEAPPLE-42/.test(bTask.result || ''), bTask?.result?.slice(0, 120));
  check("A's final answer has it too", /PINEAPPLE-42/.test(s.tasks.find((t) => t.id === task.id)?.result || '') || s.tasks.some((t) => t.agent_id === cA && t.type === 'report' && /PINEAPPLE-42/.test(t.result || '')));
  const aFiles = (await events(cA)).filter((e) => e.kind === 'files').flatMap((e) => e.data.files.map((f) => f.name));
  check("the helper's file reached A's chat across the bridge", aFiles.includes('secret.md'), aFiles.join(',') || 'none');
  const bEv = await events(cB);
  check('B showed "waiting on the team" while its helper worked', bEv.some((e) => e.kind === 'waiting'));
} catch (e) { console.log('ERROR', e.message); }
finally { await api(`/api/workflows/${A}`, null, 'DELETE'); await api(`/api/workflows/${B}`, null, 'DELETE'); }
finish();
