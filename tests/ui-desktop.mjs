import { api, state, sleep, waitFor, check, finish, launch, db as openDb, docker, chromium as getChromium, OUT, BASE, sandbox } from './lib.mjs';
const SB = await sandbox();
const out = OUT + '/';
const db = openDb();
db.prepare(`DELETE FROM approvals WHERE id='demo-ap'`).run();
const { agent } = await api('/api/agents', { name: 'Demo Scout', role: 'Temporary UI test agent', icon: '🧭', model: 'haiku', parent_id: SB.chief });
db.prepare(`INSERT INTO approvals(id,agent_id,kind,tool,input,status,ts) VALUES('demo-ap',?,'permission','Bash',?,'pending',?)`).run(agent.id, JSON.stringify({ command: 'curl -s https://example.com/report.csv -o report.csv' }), Date.now());
const browser = await launch();
const errors = [];
try {
  // mid width: panel slides over
  const m = await browser.newPage({ viewport: { width: 960, height: 820 } }); m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + `/?wf=${SB.wf}`); await m.waitForTimeout(1500);
  await m.locator(`.node[data-id="${agent.id}"] .card`).click(); await m.waitForTimeout(600);
  check('mid width: clicking a node slides the panel in', await m.locator('#agent-panel.open').count() === 1);
  check('mid width: panel is clickable (above scrim)', !!(await m.waitForFunction(() => { const r = document.querySelector('#agent-tabs').getBoundingClientRect(); const el = document.elementFromPoint(r.left + 20, r.top + 10); return !!el?.closest('#agent-panel'); }, null, { timeout: 3000 }).catch(() => null)));
  await m.screenshot({ path: `${out}w-mid.png` });
  // desktop
  const d = await browser.newPage({ viewport: { width: 1440, height: 900 } }); d.on('pageerror', (e) => errors.push(e.message));
  await d.goto(BASE + `/?wf=${SB.wf}`); await d.waitForTimeout(1500);
  check('desktop: approval tray visible with buttons', await d.locator('.ap .acts').isVisible());
  check('desktop: approval does not cover the agent panel', await d.evaluate(() => { const a = document.querySelector('.ap').getBoundingClientRect(); const p = document.querySelector('#agent-panel').getBoundingClientRect(); return a.right <= p.left; }));
  await d.locator('#open-settings').click(); await d.waitForTimeout(500);
  check('desktop: settings drawer opens', await d.locator('#settings.open').count() === 1);
  await d.screenshot({ path: `${out}w-desk-settings.png` });
  await d.keyboard.press('Escape'); await d.waitForTimeout(400);
  check('desktop: Escape closes settings', await d.locator('#settings.open').count() === 0);
  await d.screenshot({ path: `${out}w-desk.png` });
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally { await browser.close(); db.prepare(`DELETE FROM approvals WHERE id='demo-ap'`).run(); await api(`/api/agents/${agent.id}`, null, 'DELETE'); console.log(errors.length ? 'PAGE ERRORS ' + errors.join('; ') : 'no page errors'); }
await SB.cleanup();
finish();
