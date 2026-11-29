import { api, state, sleep, waitFor, check, finish, launch, db as openDb, docker, chromium as getChromium, OUT, BASE } from './lib.mjs';
const out = OUT + '/';
async function ask(agent, text, ms = 150000) {
  const { task } = await api(`/api/agents/${agent}/message`, { text });
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = await state();
    const t = st.tasks.find((x) => x.id === task.id);
    const busy = st.tasks.some((x) => ['queued', 'running'].includes(x.status));
    if (t && ['done', 'failed'].includes(t.status) && !busy) return { t, st };
    await sleep(2000);
  }
  return { t: null };
}

const A = (await api('/api/workflows', { name: 'Test A', template_id: 'tpl-blank' })).workflow.id;
const B = (await api('/api/workflows', { name: 'Test B', template_id: 'tpl-blank' })).workflow.id;
const cA = `chief-${A}`, cB = `chief-${B}`;
try {
  for (const c of [cA, cB]) await api(`/api/agents/${c}`, { model: 'haiku' }, 'PATCH');
  const st0 = await state();
  const research = st0.agents.find((a) => a.name === 'Researcher' && !a.archived);

  // 1) isolation
  let { t } = await ask(cA, `Isolation test. First call list_agents and report how many agents you see. Then try delegate_task to agent_id "${research?.id}" with task "say hi", and report exactly what happened (success or the error text). Do not create any agents.`);
  check('A sees only its own team, and cross-workflow delegate is refused', t && /not on your team|refused|error|cannot|can't/i.test(t.result) && !(await state()).tasks.some((x) => x.agent_id === research?.id), t?.result);

  // 2) one-way bridge A → B
  await api('/api/bridges', { a: A, b: B, mode: 'one-way' });
  ({ t } = await ask(cA, `Bridge test. Call list_workflows, then use message_workflow to send workflow "${B}" this task: "Reply with exactly the word pong." When the result comes back, reply with what B said.`, 200000));
  const st = await state();
  const crossed = st.tasks.find((x) => x.agent_id === cB && x.from_id === cA);
  const report = st.tasks.find((x) => x.agent_id === cA && x.type === 'report' && x.from_id === cB);
  check('A → B: task crossed the bridge to B\'s Chief', !!crossed, crossed?.result);
  check('B\'s result came back to A', !!report && /pong/i.test(report.body), report?.body);

  // 3) the bridge is send-only, so B → A must be refused
  ({ t } = await ask(cB, `Reverse bridge test. Try message_workflow to workflow "${A}" with task "say hi" and report exactly what happened.`));
  check('B → A refused on a one-way bridge', t && /no bridge|not|refused|error|cannot/i.test(t.result) && !(await state()).tasks.some((x) => x.agent_id === cA && x.from_id === cB && x.type === 'task'), t?.result);
} catch (e) { console.log('ERROR', e.message); }
finally {
  await api(`/api/workflows/${A}`, null, 'DELETE'); await api(`/api/workflows/${B}`, null, 'DELETE');
  const st = await state();
  check('test workflows deleted (agents retired, bridge removed)', !st.workflows.some((w) => [A, B].includes(w.id)) && !st.bridges.some((b) => [b.a, b.b].includes(A)) && !st.agents.some((a) => [A, B].includes(a.workflow_id) && !a.archived));
}
finish();
