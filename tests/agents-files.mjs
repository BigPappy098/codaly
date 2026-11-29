// Real agents (Haiku): a sub-agent on a light computer makes files and shares them; the cards must reach
// the requester's chat (not only the maker's). Then the dashboard is checked on desktop and phone.
import { api, state, waitFor, check, finish, launch, OUT, BASE, sandbox } from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';
const SB = await sandbox();

const events = async (id) => (await fetch(`${BASE}/api/agents/${id}/events`)).json();
const lead = (await api('/api/agents', { name: 'Files Lead', role: 'Test lead', icon: '🧪', model: 'haiku', computer: 'host', parent_id: SB.chief })).agent;
let maker = null;
try {
  const { task } = await api(`/api/agents/${lead.id}/message`, { text: `File test. Create ONE standing helper agent named "Maker" (model haiku, computer light). Delegate this to it, word for word: "On your computer create these four files in /home/agent/out: report.md (a short markdown report with a heading and 3 bullet points about otters), data.csv (columns name,length_cm,weight_kg with 5 otter species), page.html (a small styled HTML page titled Otters), chart.svg (a simple SVG bar chart of the weights). Then call share_file once for each of the four files. Reply 'shared' when done." When Maker reports back, reply "ok".` });
  const done = await waitFor(async () => { const s = await state(); return s.tasks.find((t) => t.id === task.id && t.status === 'done') && !s.tasks.some((t) => ['queued', 'running'].includes(t.status)) ? s : null; }, 300000);
  maker = done?.agents.find((a) => a.parent_id === lead.id && a.name === 'Maker');
  check('lead finished and Maker exists', !!done && !!maker);
  const mk = (await events(maker.id)).filter((e) => e.kind === 'files').flatMap((e) => e.data.files.map((f) => f.kind));
  const ld = (await events(lead.id)).filter((e) => e.kind === 'files').flatMap((e) => e.data.files.map((f) => f.kind));
  check('Maker shared all four files', ['markdown', 'table', 'html', 'image'].every((k) => mk.includes(k)), mk.join(','));
  check('the cards reached the Lead\'s chat', ['markdown', 'table', 'html', 'image'].every((k) => ld.includes(k)), ld.join(','));
  const rels = (await events(lead.id)).filter((e) => e.kind === 'files').flatMap((e) => e.data.files.map((f) => f.rel));
  check('no duplicate file cards in the Lead\'s chat', rels.length === new Set(rels).size, `${rels.length} cards, ${new Set(rels).size} unique`);
  const st2 = await state();
  const report = st2.tasks.find((t) => t.agent_id === lead.id && t.type === 'report');
  check('the result tells the Lead where the files are', /📎 Files .*→ \//.test(report?.body || ''), (report?.body || '').split('📎')[1]?.slice(0, 120));
  const evAll = [...await events(lead.id), ...await events(maker.id)];
  check('no approval prompts needed', !evAll.some((e) => e.kind === 'approval'), evAll.filter((e) => e.kind === 'approval').map((e) => e.data.tool).join(','));

  const browser = await launch(); const errors = [];
  for (const [w, h, tag, mobile] of [[1440, 900, 'desk', false], [390, 844, 'phone', true]]) {
    const p = await browser.newPage({ viewport: { width: w, height: h }, ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`${BASE}/?wf=${SB.wf}&agent=${lead.id}&view=chat`); await p.waitForTimeout(2500);
    const cards = await p.locator('#feed .fcard').count();
    check(`${tag}: file cards render in the Lead's chat`, cards >= 4, `${cards} cards`);
    check(`${tag}: consecutive files grouped into one block`, await p.locator('#feed .files').count() === 1, `${await p.locator('#feed .files').count()} blocks`);
    check(`${tag}: spreadsheet previews as a table`, await p.locator('#feed .fcard.k-table table').count() >= 1);
    check(`${tag}: report renders as markdown`, await p.locator('#feed .fcard.k-markdown .fmd').count() >= 1);
    check(`${tag}: image shows inline`, await p.locator('#feed .fcard.k-image img').count() >= 1);
    await p.locator('#feed .fcard.k-table').last().scrollIntoViewIfNeeded();
    await p.screenshot({ path: `${OUT}/files-${tag}-chat.png` });
    await p.locator('#feed .fcard.k-table [data-fopen].btn').last()[mobile ? 'tap' : 'click'](); await p.waitForTimeout(800);
    check(`${tag}: Open shows the full table in the viewer`, await p.locator('#dlg-file[open] .ftable.full table tr').count() >= 6);
    await p.screenshot({ path: `${OUT}/files-${tag}-viewer.png` });
    await p.locator('#fv-close').click(); await p.close();
  }
  await browser.close();
  check('no page errors', !errors.length, errors.join(' | '));
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  if (maker) await api(`/api/agents/${maker.id}`, null, 'DELETE');
  await api(`/api/agents/${lead.id}`, null, 'DELETE');
  // remove the test's files from the shared folder
  const s = await state(); const tasks = s.tasks.filter((t) => [lead.id, maker?.id].includes(t.agent_id)).map((t) => t.id);
  for (const id of tasks) fs.rmSync(path.join(ROOT, 'workspaces', '_shared', 'outputs', `task-${id}`), { recursive: true, force: true });
}
await SB.cleanup();
finish();
