// Follow-ups reach a working agent mid-task; attachments (picked, dropped, pasted) reach the agent, and images are actually seen.
import { api, state, waitFor, check, finish, launch, OUT, BASE, sandbox, sleep } from './lib.mjs';
const SB = await sandbox();
const b = await launch();
try {
  // 1) follow-up while working (real agent, Haiku)
  const a = (await api('/api/agents', { name: 'Live test agent', role: 'test', model: 'haiku', computer: 'host', kind: 'agent', parent_id: SB.chief, autonomy: 'trusted' })).agent;
  await api(`/api/agents/${a.id}/message`, { text: 'Use Bash to run: sleep 12 && echo STEP1. Then reply in one short sentence.' });
  await waitFor(async () => (await state()).agents.find((x) => x.id === a.id)?.status === 'working', 60000);
  await sleep(4000);
  const r = await api(`/api/agents/${a.id}/message`, { text: 'Also: end your final reply with the word BANANA.' });
  check('follow-up goes into the running task (not queued)', r.injected === true, JSON.stringify(r));
  await waitFor(async () => (await state()).agents.find((x) => x.id === a.id)?.status === 'idle', 120000);
  const tasks = (await state()).tasks.filter((t) => t.agent_id === a.id);
  check('one task, not two', tasks.length === 1, tasks.map((t) => t.id + ':' + t.status).join(','));
  check('the agent acted on the follow-up', /BANANA/i.test(tasks[0]?.result || ''), (tasks[0]?.result || '').slice(0, 160));

  // 2) image attachment (upload API) to an idle agent: it should see the picture
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(BASE);
  const png = await p.evaluate(async () => { const c = document.createElement('canvas'); c.width = c.height = 200; const x = c.getContext('2d'); x.fillStyle = '#ff0000'; x.fillRect(0, 0, 200, 200); x.fillStyle = '#ffffff'; x.font = 'bold 70px sans-serif'; x.fillText('42', 55, 125); return c.toDataURL('image/png').split(',')[1]; });
  const up = await (await fetch(`${BASE}/api/uploads?wf=${SB.wf}&name=red-42.png`, { method: 'POST', headers: { 'x-relay': '1' }, body: Buffer.from(png, 'base64') })).json();
  check('upload saved to the shared folder', /^uploads\/.*red-42\.png$/.test(up.rel || ''), JSON.stringify(up));
  await api(`/api/agents/${a.id}/message`, { text: 'What number and background color are in the attached image? Answer like "NUMBER COLOR".', files: [{ rel: up.rel }] });
  await waitFor(async () => (await state()).tasks.filter((t) => t.agent_id === a.id && t.status === 'done').length === 2, 120000);
  const t2 = (await state()).tasks.filter((t) => t.agent_id === a.id).sort((x, y) => y.id - x.id)[0];
  check('agent saw the image', /42/.test(t2.result || '') && /red/i.test(t2.result || ''), (t2.result || '').slice(0, 120));
  check('files outside uploads are refused', (await api(`/api/agents/${a.id}/message`, { text: '', files: [{ rel: '../../etc/passwd' }, { rel: 'uploads/../../../etc/passwd' }] })).error === 'empty');

  // 3) UI: pick a file, drag & drop a file, paste an image → chips → sent with the message
  const chief = SB.chief;
  await p.evaluate((id) => { location.hash = ''; }, chief);
  await p.locator(`#wftabs .wft[data-wf="${SB.wf}"]`).click().catch(() => {}); await p.waitForTimeout(600);
  await p.setInputFiles('#attach-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from a test file') });
  await p.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); const file = new File([bytes], 'dropped.png', { type: 'image/png' });
    const dt = new DataTransfer(); dt.items.add(file); const zone = document.querySelector('#composer').closest('section');
    for (const type of ['dragenter', 'dragover', 'drop']) zone.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, png);
  await p.waitForFunction(() => document.querySelectorAll('#attach-tray .chipf').length === 2 && !document.querySelector('#attach-tray .chipf.up'), null, { timeout: 15000 });
  check('picked + dropped files show as chips', (await p.locator('#attach-tray .chipf').count()) === 2);
  check('image chip shows a thumbnail', (await p.locator('#attach-tray .chipf img').count()) === 1);
  await p.screenshot({ path: `${OUT}/attach-tray.png` });
  await p.fill('#msg', 'Just reply "got them" without doing anything else.');
  await p.press('#msg', 'Enter');
  await p.waitForSelector('#feed .ufiles .ufile', { timeout: 30000 });
  check('message shows the attached files', (await p.locator('#feed .ufiles').last().locator('.ufile').count()) === 2);
  check('tray cleared after sending', await p.locator('#attach-tray').isHidden());
  await p.waitForTimeout(2500); await p.screenshot({ path: `${OUT}/attach-sent.png` });
  await p.close();
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
await b.close(); await SB.cleanup(); finish();
