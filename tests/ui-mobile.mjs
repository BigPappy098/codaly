import { api, state, sleep, waitFor, check, finish, launch, db as openDb, docker, chromium as getChromium, OUT, BASE, sandbox } from './lib.mjs';
const SB = await sandbox();
const out = OUT + '/';

// clean leftovers from earlier runs, then create a temporary agent + a fake pending approval (display only)
const db = openDb();
db.prepare(`DELETE FROM approvals WHERE id='demo-ap'`).run();
for (const a of (await (await fetch(BASE + '/api/state')).json()).agents) if (a.name === 'Demo Scout' && !a.archived) await api(`/api/agents/${a.id}`, null, 'DELETE');
const { agent } = await api('/api/agents', { name: 'Demo Scout', role: 'Temporary UI test agent', icon: '🧭', model: 'haiku', workstation: 'isolated', parent_id: SB.chief });
db.prepare(`INSERT INTO approvals(id,agent_id,kind,tool,input,status,ts) VALUES('demo-ap',?,'permission','Bash',?,'pending',?)`).run(agent.id, JSON.stringify({ command: 'curl -s https://example.com/report.csv -o report.csv' }), Date.now());

try {
const browser = await launch();
const p = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
await p.goto(BASE + `/?wf=${SB.wf}&view=flow`); await p.waitForTimeout(1600);
await p.screenshot({ path: `${out}mt-1-flow-approval.png` });
check('approval banner visible', await p.locator('.ap').isVisible());
check('approval starts compact (buttons hidden)', !(await p.locator('.ap .acts').isVisible()));
await p.locator('#tabbar [data-view="chat"]').tap(); await p.waitForTimeout(300);
check('chat box not covered by approval', await p.evaluate(() => { const b = document.querySelector('.box').getBoundingClientRect(); const a = document.querySelector('.ap').getBoundingClientRect(); return b.bottom <= a.top + 1; }));
await p.locator('.ap .ap-h').tap(); await p.waitForTimeout(300);
check('tapping the banner expands it', await p.locator('.ap .acts').isVisible());
await p.screenshot({ path: `${out}mt-6-approval-open.png` });
await p.locator('.ap .ap-h').tap(); await p.waitForTimeout(200);
await p.locator('#tabbar [data-view="flow"]').tap(); await p.waitForTimeout(500);

// tap node in flow → sheet
await p.locator(`.node[data-id="${agent.id}"] .card`).tap(); await p.waitForTimeout(600);
check('tapping a node opens the agent sheet', await p.locator('#agent-panel.open').count() === 1);
check('sheet shows that agent', (await p.textContent('#agent-head h3')).includes('Demo Scout'));
await p.screenshot({ path: `${out}mt-2-sheet.png` });

// model change in sheet
await p.locator('#tab-overview .seg[data-name="model"] [data-v="sonnet"]').tap(); await p.waitForTimeout(500);
const st = await (await fetch(BASE + '/api/state')).json();
check('model change from sheet saves', st.agents.find((a) => a.id === agent.id).model === 'sonnet');

// computer tab
await p.locator('#agent-tabs [data-tab="computer"]').tap(); await p.waitForTimeout(300);
check('computer tab renders', await p.locator('#tab-computer .seg').isVisible());

// message button → chat with this agent
await p.locator('#agent-tabs [data-tab="overview"]').tap();
await p.locator('[data-act="message"]').tap(); await p.waitForTimeout(600);
check('Message jumps to chat with that agent', (await p.getAttribute('#app', 'data-view')) === 'chat' && (await p.textContent('#chat-who')).includes('Demo Scout'));
check('sheet closed after Message', await p.locator('#agent-panel.open').count() === 0);
await p.screenshot({ path: `${out}mt-3-chat.png` });

// agent strip switch
await p.locator(`#strip button[data-id="${SB.chief}"]`).tap(); await p.waitForTimeout(500);
check('strip switches chat to Chief', (await p.textContent('#chat-who')).includes('Chief'));

// model menu from chat header
await p.locator('#model-pill').tap(); await p.waitForTimeout(300);
check('model menu opens on tap', await p.locator('#model-menu').isVisible());
await p.screenshot({ path: `${out}mt-4-menu.png` });
await p.locator('#feed').tap({ position: { x: 20, y: 20 } }).catch(() => {});

// team view → sheet → drag to close
await p.locator('#tabbar [data-view="team"]').tap(); await p.waitForTimeout(400);
await p.locator(`.tm[data-id="${agent.id}"]`).tap(); await p.waitForTimeout(500);
check('team row opens the sheet', await p.locator('#agent-panel.open').count() === 1);
const hb = await p.locator('#sheet-handle').boundingBox();
await p.mouse.move(hb.x + hb.width / 2, hb.y + 8); await p.mouse.down(); await p.mouse.move(hb.x + hb.width / 2, hb.y + 220, { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(500);
check('dragging the handle down closes the sheet', await p.locator('#agent-panel.open').count() === 0);

// settings sheet
await p.locator('#open-settings').tap(); await p.waitForTimeout(500);
check('settings opens on phone', await p.locator('#settings.open').count() === 1);
await p.screenshot({ path: `${out}mt-5-settings.png` });
await p.locator('#settings [data-close]').tap(); await p.waitForTimeout(400);

// tasks view
await p.locator('#tabbar [data-view="tasks"]').tap(); await p.waitForTimeout(300);
check('tasks view shows list', await p.locator('#task-list-m').isVisible());

// no horizontal overflow anywhere
const ow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
check(`no sideways scrolling (overflow ${ow}px)`, ow <= 0);

console.log(errors.length ? 'PAGE ERRORS:\n' + errors.join('\n') : 'no page errors');
await browser.close();
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  db.prepare(`DELETE FROM approvals WHERE id='demo-ap'`).run();
  await api(`/api/agents/${agent.id}`, null, 'DELETE');
}
await SB.cleanup();
finish();
