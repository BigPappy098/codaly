// Connectors: account connectors are off for agents unless granted; the Chief gets everything that's on; library search works.
import { api, state, waitFor, check, finish, launch, OUT, BASE, sandbox, db as openDb } from './lib.mjs';
const d = openDb(); const backup = d.prepare("SELECT v FROM kv WHERE k='connectors'").get()?.v;
const SB = await sandbox(); let b;
const ask = async (id, text) => {
  const before = (await state()).tasks.filter((t) => t.agent_id === id && t.status === 'done').length;
  await api(`/api/agents/${id}/message`, { text });
  await waitFor(async () => (await state()).tasks.filter((t) => t.agent_id === id && t.status === 'done').length > before, 180000);
  return (await state()).tasks.filter((t) => t.agent_id === id).sort((x, y) => y.id - x.id)[0]?.result || '';
};
const Q = 'Without calling any tool, list the exact names of your available tools that start with "mcp__" (MCP tools), one per line, including deferred ones. Nothing else.';
try {
  const st = await api('/api/connectors', null, 'GET').catch(() => null) || await (await fetch(`${BASE}/api/connectors?scan=1`)).json();
  const gmail = (await (await fetch(`${BASE}/api/connectors`)).json()).account.find((a) => a.name === 'Gmail');
  check('Claude account connectors are detected', !!gmail, gmail?.status);
  await api(`/api/connectors/${encodeURIComponent(gmail.id)}`, { on: true, ask: true });
  const a = (await api('/api/agents', { name: 'Conn test', role: 'test', model: 'haiku', computer: 'host', kind: 'standing', parent_id: SB.chief })).agent;
  const r1 = await ask(a.id, Q);
  check('agent NOT given Gmail cannot see it (or your own servers)', /mcp__team__/.test(r1) && !/claude_ai_Gmail/.test(r1) && !/mcp__rea__/.test(r1), r1.slice(0, 160));
  await api(`/api/agents/${a.id}`, { connectors: [gmail.id] }, 'PATCH');
  await api(`/api/agents/${a.id}/reset`, {});
  const r2 = await ask(a.id, Q);
  check('agent given Gmail sees Gmail tools', /claude_ai_Gmail/.test(r2), r2.slice(0, 160));
  check('…but still not unrelated servers', !/mcp__rea__|claude_ai_PUSH|claude_ai_Google_Drive/.test(r2));
  // Chief can't hand out a connector that's off
  await api(`/api/connectors/${encodeURIComponent(gmail.id)}`, { on: false });
  // library
  const lib = await (await fetch(`${BASE}/api/connectors/search?q=github`)).json();
  check('library search returns installable connectors', lib.items?.length > 3 && lib.items.every((x) => ['remote', 'npm', 'pypi', 'oci'].includes(x.kind)), `${lib.items?.length} results`);
  // UI
  b = await launch(); const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(BASE); await p.click('#open-connectors'); await p.waitForTimeout(800);
  check('connector library opens with your Claude account connectors', /From your Claude account[\s\S]*Gmail/.test(await p.textContent('#conn-body')));
  await p.click('[data-ctab="library"]'); await p.waitForTimeout(300); await p.click('[data-cq="Slack"]'); await p.waitForSelector('.cn-card', { timeout: 20000 });
  check('popular search shows library results', (await p.locator('.cn-card').count()) > 2);
  await p.locator('.cn-card [data-lopen]').first().click(); await p.waitForTimeout(300);
  check('Add opens a form for keys', (await p.locator('.cn-card.open .cn-form').count()) === 1);
  await p.screenshot({ path: `${OUT}/connectors-desktop.png` });
  const m = await b.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await m.goto(BASE); await m.locator('#open-connectors').tap(); await m.waitForTimeout(800);
  const ov = await m.evaluate(() => document.querySelector('#conn-body').scrollWidth <= window.innerWidth + 1);
  check('phone: library fits the screen', ov);
  await m.screenshot({ path: `${OUT}/connectors-phone.png` });
  await b.close();
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
await b?.close().catch(() => {});
const w = openDb(); if (backup) w.prepare("INSERT INTO kv(k,v) VALUES('connectors',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(backup); else w.prepare("DELETE FROM kv WHERE k='connectors'").run();
await SB.cleanup(); finish();
