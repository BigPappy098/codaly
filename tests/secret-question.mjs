// ask_user with secret: true → hidden field; the agent receives the answer once; nothing is saved in the DB or chat.
import fs from 'node:fs';
import { api, state, check, finish, launch, db, BASE, OUT, ROOT, sandbox } from './lib.mjs';
const d = db();
const SB = await sandbox(); const chief = { id: SB.chief };
const token = fs.readFileSync(`${ROOT}/data/internal.token`, 'utf8').trim();
const internal = (p, body, method = 'POST') => fetch(`${BASE}${p}`, { method, headers: { 'content-type': 'application/json', 'x-relay-token': token, 'x-relay-agent': chief.id }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const SECRET = 'hunter2-' + Date.now();
const b = await launch();
try {
  const { id } = await internal('/internal/approvals', { kind: 'question', tool: 'ask_user', input: { question: 'Test: what is the demo password?', secret: true } });
  check('secret question created', !!id);
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(BASE); await p.waitForSelector(`.ap[data-id="${id}"]`, { timeout: 15000 });
  const el = p.locator(`.ap[data-id="${id}"]`);
  if (!(await el.locator('.ap-secret').isVisible())) await el.locator('.ap-h').click();
  check('answer field is a hidden password field', (await el.locator('input.ap-secret').getAttribute('type')) === 'password');
  await el.locator('.ap-secret').fill(SECRET); await el.locator('[data-d="answer"]').click(); await p.waitForTimeout(800);
  const row = d.prepare('SELECT answer FROM approvals WHERE id=?').get(id);
  check('secret not stored in the database', row && !row.answer.includes(SECRET), row?.answer);
  const evs = d.prepare("SELECT COUNT(*) n FROM events WHERE data LIKE ?").get(`%${SECRET}%`).n;
  check('secret not in chat history', evs === 0);
  const got = await internal(`/internal/approvals/${id}`, null, 'GET');
  check('agent receives the real answer once', got.answer === SECRET);
  const again = await internal(`/internal/approvals/${id}`, null, 'GET');
  check('…and only once', again.answer !== SECRET);
  await p.screenshot({ path: `${OUT}/secret-question.png` });
  // password warning in chat
  p.once('dialog', async (dlg) => { check('warns before sending a password in chat', /password or key/.test(dlg.message())); await dlg.dismiss(); });
  await p.fill('#msg', 'my sudo password is qwerty123'); await p.press('#msg', 'Enter'); await p.waitForTimeout(500);
  check('message kept (not sent) after cancelling', (await p.inputValue('#msg')).includes('qwerty123'));
  await p.fill('#msg', '');
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
await b.close(); await SB.cleanup(); finish();
