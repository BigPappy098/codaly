import { api, state, sleep, waitFor, check, finish, launch, db as openDb, docker, chromium as getChromium, OUT, BASE, sandbox } from './lib.mjs';
const SB = await sandbox();
const out = OUT + '/';

const { agent } = await api('/api/agents', { name: 'Light Test', role: 'Temporary test agent', icon: '🪶', model: 'haiku', computer: 'light', parent_id: SB.chief });
const id = agent.id, cn = `relay-ws-${id}`;
try {
  check('new agent defaults to light mode', agent.ws_mode === 'light' && agent.workstation === 'isolated');
  await api(`/api/agents/${id}/message`, { text: 'Use your browser tool to open https://example.com and tell me the document title. Then use your shell tool to run: nproc. Reply in one short sentence with both results.' });
  const t = await waitFor(async () => (await state()).tasks.find((x) => x.agent_id === id && ['done', 'failed'].includes(x.status)));
  check('agent finished the task on a light computer', t?.status === 'done', (t?.result || '').replace(/\s+/g, ' ').slice(0, 120));
  check('container runs in light mode', docker('inspect', '-f', '{{index .Config.Labels "relay.mode"}}', cn) === 'light');
  const mem = docker('stats', '--no-stream', '--format', '{{.MemUsage}}', cn).split(' / ')[0];
  check('light computer memory', parseFloat(mem) < 400, mem);
  const shot = await fetch(`${BASE}/api/agents/${id}/screen.jpg?w=600`);
  const buf = Buffer.from(await shot.arrayBuffer());
  check('live preview from headless browser', shot.ok && buf.length > 2000, `${buf.length} bytes`);

  // set a "login" cookie in light mode
  const cdp = docker('port', cn, '9223').split(':').pop();
  let b = await getChromium().connectOverCDP(`http://127.0.0.1:${cdp}`);
  let ctx = b.contexts()[0]; let p = await ctx.newPage();
  await p.goto('https://example.com', { timeout: 30000 });
  await p.evaluate(() => { document.cookie = 'relay_login=kept; max-age=86400; path=/'; });
  await p.close(); await b.close();

  // switch to desktop (as the user would, to take control)
  await api(`/api/agents/${id}/computer`, { action: 'mode', mode: 'desktop', wake: true });
  const up = await waitFor(async () => { const a = (await state()).agents.find((x) => x.id === id); return a.ws_mode === 'desktop' && a.ws_status === 'running'; }, 90000);
  check('switched to desktop and booted', !!up);
  check('container now in desktop mode', docker('inspect', '-f', '{{index .Config.Labels "relay.mode"}}', cn) === 'desktop');
  const vnc = await fetch(`${BASE}/ws/${id}/vnc/vnc_lite.html`);
  check('desktop live view available', vnc.ok);
  const cdp2 = docker('port', cn, '9223').split(':').pop();
  b = await getChromium().connectOverCDP(`http://127.0.0.1:${cdp2}`);
  ctx = b.contexts()[0];
  const cookies = await ctx.cookies('https://example.com');
  check('login cookie survived the switch', cookies.some((c) => c.name === 'relay_login' && c.value === 'kept'), cookies.map((c) => c.name).join(',') || 'none');
  await b.close();
  const memD = docker('stats', '--no-stream', '--format', '{{.MemUsage}}', cn).split(' / ')[0];
  console.log('      desktop memory for comparison:', memD);

  // and back to light
  await api(`/api/agents/${id}/computer`, { action: 'mode', mode: 'light', wake: true });
  const back = await waitFor(async () => { const a = (await state()).agents.find((x) => x.id === id); return a.ws_mode === 'light' && a.ws_status === 'running'; }, 90000);
  check('switched back to light', !!back && docker('inspect', '-f', '{{index .Config.Labels "relay.mode"}}', cn) === 'light');
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  await api(`/api/agents/${id}`, null, 'DELETE'); await sleep(2500);
  check('retire removes the computer and its files', !docker('ps', '-a', '-q', '-f', `name=${cn}`) && !docker('volume', 'ls', '-q', '-f', `name=${cn}`));
}
await SB.cleanup();
finish();
