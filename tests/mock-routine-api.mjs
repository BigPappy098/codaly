// Stand-in for Anthropic's routine "fire" endpoint, for testing Codaly's cloud workers without a real routine.
// It behaves like a cloud session that follows Codaly's job protocol: saves the helper script, reports progress,
// asks one question (and waits for the answer), then returns a result with a file attached.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const PORT = Number(process.env.MOCK_PORT) || 4799;
const run = (args) => new Promise((r) => execFile('python3', args, { timeout: 120000 }, (e, out, err) => r({ code: e ? 1 : 0, out: String(out), err: String(err) })));
const fired = [];

http.createServer(async (req, res) => {
  if (req.url === '/fired') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(fired)); }
  const m = req.url.match(/^\/v1\/claude_code\/routines\/(trig_\w+)\/fire$/);
  if (!m || req.method !== 'POST') { res.writeHead(404); return res.end(); }
  let raw = ''; for await (const c of req) raw += c;
  const ok = req.headers.authorization === 'Bearer sk-ant-oat01-test-token' && req.headers['anthropic-version'];
  if (!ok) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid token' } })); }
  const { text } = JSON.parse(raw);
  const session = `session_mock${Date.now()}`;
  fired.push({ routine: m[1], chars: text.length, session });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'routine_fire', claude_code_session_id: session, claude_code_session_url: `https://claude.ai/code/${session}` }));

  // act like the cloud agent
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mockcloud-'));
  const helper = text.match(/```python\n([\s\S]*?)```/)[1];
  const h = path.join(dir, 'relay.py'); fs.writeFileSync(h, helper);
  const connection = /Connection test/.test(text);
  await run([h, 'progress', connection ? 'connected' : 'Reading the task']);
  if (connection) { fs.writeFileSync(path.join(dir, 'r.md'), 'connected'); await run([h, 'result', path.join(dir, 'r.md')]); return; }
  await run([h, 'progress', 'Crunching numbers']);
  const ans = await run([h, 'ask', 'Should I include the appendix?']);
  fs.writeFileSync(path.join(dir, 'report.csv'), 'name,value\nalpha,1\nbeta,2\n');
  fs.writeFileSync(path.join(dir, 'r.md'), `# Mock cloud report\nThe user answered: ${ans.out.trim()}\nAll done.`);
  const r = await run([h, 'result', path.join(dir, 'r.md'), path.join(dir, 'report.csv')]);
  if (r.code) console.error('result failed', r.err);
}).listen(PORT, '127.0.0.1', () => console.log(`mock routine API on :${PORT}`));
