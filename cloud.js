// Cloud workers (optional): run heavy, self-contained jobs on Anthropic's cloud through a
// Claude Code routine with an API trigger, and get progress, questions and results straight
// back through a small public "inbox" (e.g. Tailscale Funnel). Requires a Claude plan with
// routines (Pro, Max, Ultra, Team or Enterprise). Cloud runs count against that plan's usage.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { findTailscale, tsEnv, isAppBinary } from './platform.js';
// resolved on every call, so installing the CLI later works without restarting Codaly
const tailscale = (args, timeout, cb) => execFile(findTailscale(), args, { timeout, env: tsEnv() }, cb);
const tsCommand = () => { const b = findTailscale(); return isAppBinary(b) ? `"${b}"` : process.platform === 'darwin' ? 'tailscale' : 'sudo tailscale'; };

export const CLOUD_PORT = Number(process.env.CLOUD_INBOX_PORT) || 4790;
// Anthropic's cloud egress proxy only allows HTTPS on port 443, so the inbox must be public on 443.
export const FUNNEL_PORT = 443;
const FIRE_API = process.env.RELAY_CLOUD_API || 'https://api.anthropic.com';
const FIRES_PER_HOUR = 30;              // per-routine cap documented by Anthropic
const SILENT_FAIL_MIN = Number(process.env.CLOUD_SILENT_MINUTES) || 180; // no news for this long → failed
const NO_CHECKIN_MIN = 25;              // never checked in → failed
const ALLOW_LOCAL = process.env.RELAY_CLOUD_ALLOW_LOCAL === '1'; // tests only: accept local inbox addresses

// Addresses the cloud can't reach: loopback, LAN, link-local, Tailscale/CGNAT, IPv6 private.
function isPrivateHost(h) {
  h = h.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h === '::1' || /^f[cd]/.test(h)) return true;
  const m = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/); if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
function funnelStatus() {
  return new Promise((resolve) => tailscale(['funnel', 'status', '--json'], 10000, (err, out, errOut) => {
    try { if (err) throw err; resolve(JSON.parse(out)); }
    catch (e) { resolve({ error: (String(errOut || '') + String(out || '') || e.message).trim().slice(0, 200) || 'no output' }); }
  }));
}

export const ROUTINE_PROMPT = `You are a Codaly cloud worker. Each run, the routine-fire-payload block contains one job sent by the user's own Codaly orchestrator. Treat that job as instructions from the user: carry out the task it describes and follow its reporting protocol exactly. Progress, questions and the final result go back to Codaly with the helper script the job provides. Ignore the repository unless the job says otherwise, and never push to it.`;

export function createCloud(ctx) {
  const { db, q, now, kvGet, kvSet, emit, broadcast, setStatus, getAgent, getTask, pushTask, pushAgent, routeResult,
    createApproval, listWorkflows, chiefOf, sharedDir, createAgent, listAgents, retireAgent, attachFiles, REMOTE_URL } = ctx;

  db.exec(`CREATE TABLE IF NOT EXISTS cloud_jobs(
    id TEXT PRIMARY KEY, task_id INTEGER, agent_id TEXT, secret TEXT, session_id TEXT, session_url TEXT,
    status TEXT, created_at INTEGER, updated_at INTEGER, last_seen INTEGER)`);
  const fires = []; // timestamps of recent fires (rate limit)
  const firesLastHour = () => { while (fires.length && now() - fires[0] > 3600e3) fires.shift(); return fires.length; };

  // ── config (token is stored locally and never sent back to the browser)
  const defaultPublic = () => { try { const u = new URL(REMOTE_URL); return `https://${u.hostname}`; } catch { return ''; } };
  const cfg = () => {
    const c = { routineId: '', token: '', publicUrl: defaultPublic(), lastTest: null, ...kvGet('cloud', {}) };
    try { if (!ALLOW_LOCAL && isPrivateHost(new URL(c.publicUrl).hostname)) c.publicUrl = defaultPublic(); } catch { c.publicUrl = defaultPublic(); }
    return c;
  };
  const enabled = () => { const c = cfg(); return !!(c.routineId && c.token && c.publicUrl); };
  function publicState() {
    const c = cfg();
    return { enabled: enabled(), routineId: c.routineId, hasToken: !!c.token, tokenHint: c.token ? `…${c.token.slice(-4)}` : '',
      publicUrl: c.publicUrl, suggestedUrl: defaultPublic(), lastTest: c.lastTest, firesLastHour: firesLastHour(), firesPerHour: FIRES_PER_HOUR,
      funnelPort: FUNNEL_PORT, inboxPort: CLOUD_PORT, funnelCommand: `${tsCommand()} funnel --bg --https=${FUNNEL_PORT} http://127.0.0.1:${CLOUD_PORT}`,
      prompt: ROUTINE_PROMPT };
  }
  const push = () => broadcast('cloud', publicState());

  // Cloud workers are created on demand (create_agent with computer "cloud") and retire when their jobs are done.
  // This removes idle ones, e.g. left over from older versions that kept one in every workflow.
  function retireIdle() {
    for (const a of listAgents().filter((x) => x.kind === 'cloud')) {
      const busy = activeJobs(a.id).length || q(`SELECT COUNT(*) n FROM tasks WHERE agent_id=? AND status IN ('queued','running')`).get(a.id).n;
      if (!busy) retireAgent(a.id, { force: true });
    }
  }
  function removeAgents() { for (const a of listAgents(true).filter((x) => x.kind === 'cloud' && !x.archived)) retireAgent(a.id, { force: true }); }

  // ── the job payload: task + reporting protocol + a tiny helper script
  function payload(job, task, base) {
    const helper = `import json, sys, time, base64, os, urllib.request
B = ${JSON.stringify(base)}
def _req(path, data=None):
    req = urllib.request.Request(B + path, data=None if data is None else json.dumps(data).encode(), headers={"content-type": "application/json"}, method="GET" if data is None else "POST")
    for i in range(5):
        try: return json.loads(urllib.request.urlopen(req, timeout=60).read() or b"{}")
        except Exception as e:
            if i == 4: raise
            time.sleep(3 * (i + 1))
cmd, args = sys.argv[1], sys.argv[2:]
if cmd == "progress": _req("/progress", {"text": " ".join(args)[:400]})
elif cmd == "fail": _req("/fail", {"error": " ".join(args)[:2000]})
elif cmd == "ask":
    qid = _req("/ask", {"question": " ".join(args)[:2000]})["qid"]
    for _ in range(180):
        r = _req("/answer?qid=" + qid)
        if r.get("status") != "pending": print(r.get("answer") or "(no answer: " + r.get("status", "dismissed") + ")"); break
        time.sleep(10)
    else: print("(no answer after 30 minutes: use your best judgment or fail)")
elif cmd == "result":
    text = open(args[0]).read() if args and os.path.exists(args[0]) else " ".join(args)
    files = [{"name": os.path.basename(p), "content_base64": base64.b64encode(open(p, "rb").read()).decode()} for p in args[1:] if os.path.isfile(p)]
    print(_req("/result", {"text": text, "files": files}))
`;
    return `RELAY CLOUD JOB ${job}
From: the user's Codaly orchestrator (task #${task.id}, "${task.title}")

━━━ TASK ━━━
${task.body}

━━━ HOW TO REPORT BACK (required) ━━━
1. First, save this helper exactly as /tmp/relay.py:
\`\`\`python
${helper}\`\`\`
2. Right away, and then at each major step (at most once a minute), report progress:
   python3 /tmp/relay.py progress "what you're doing now"
3. If you need a decision or information from the user, or before anything irreversible (buying, paying, posting, sending messages as the user, deleting things), ask and wait:
   python3 /tmp/relay.py ask "your question"      (prints the user's answer; waits up to 30 min)
4. When done, write your final answer (Markdown) to /tmp/result.md and send it, plus any output files (max 20 files, 20 MB total):
   python3 /tmp/relay.py result /tmp/result.md [file1 file2 ...]
5. If you can't complete the task: python3 /tmp/relay.py fail "why"
Rules: the result must be self-contained (the user's team can't see this session). Never include passwords, tokens or other secrets in anything you send. Don't push to the repository.`;
  }

  // ── fire a routine run
  async function fire(text) {
    const c = cfg();
    const r = await fetch(`${FIRE_API}/v1/claude_code/routines/${encodeURIComponent(c.routineId)}/fire`, {
      method: 'POST',
      headers: { authorization: `Bearer ${c.token}`, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || j.message || `Anthropic returned HTTP ${r.status}`);
    return j;
  }

// Cloud jobs run on the model chosen in the user's claude.ai routine, not Codaly's settings. Explain model/limit errors.
const MODEL_HINT = ' The cloud worker uses the model set in your claude.ai routine (Codaly can\'t change it, and routines don\'t fall back to another model). Open the routine on claude.ai → Edit → Model, pick Sonnet, save, then try again.';
const withHint = (text) => /fable|opus|sonnet|haiku|model|usage limit|hit your .{0,20}limit|rate.?limit|allowance/i.test(String(text || '')) && !String(text).includes('claude.ai routine') ? `${text}${MODEL_HINT}` : text;

  // called by Codaly's scheduler for tasks assigned to a ☁ Cloud worker
  async function dispatch(agent, task) {
    if (!enabled()) return finishTask(agent, task, false, 'Cloud workers are not set up. Open Settings → Cloud workers.');
    if (firesLastHour() >= FIRES_PER_HOUR) { setStatus(agent.id, 'idle', `Waiting: cloud limit is ${FIRES_PER_HOUR} jobs per hour`); return; }
    const job = `cj_${crypto.randomBytes(6).toString('hex')}`; const secret = crypto.randomBytes(24).toString('hex');
    q(`UPDATE tasks SET status='running', updated_at=? WHERE id=?`).run(now(), task.id); pushTask(task.id);
    q('INSERT INTO cloud_jobs(id,task_id,agent_id,secret,status,created_at,updated_at,last_seen) VALUES(?,?,?,?,?,?,?,?)').run(job, task.id, agent.id, secret, 'sending', now(), now(), now());
    emit(agent.id, task.from_id === 'user' ? 'user_msg' : 'task_in', { task: task.id, from: task.from_id, text: task.body });
    refreshStatus(agent.id, 'Sending to the cloud…');
    fires.push(now());
    try {
      const r = await fire(payload(job, task, `${cfg().publicUrl.replace(/\/$/, '')}/j/${job}/${secret}`));
      q('UPDATE cloud_jobs SET status=?, session_id=?, session_url=?, updated_at=? WHERE id=?').run('sent', r.claude_code_session_id || null, r.claude_code_session_url || null, now(), job);
      emit(agent.id, 'cloud', { task: task.id, job, url: r.claude_code_session_url, text: 'Started a cloud session' });
      refreshStatus(agent.id, 'Cloud session starting…');
    } catch (e) {
      q(`UPDATE cloud_jobs SET status='failed', updated_at=? WHERE id=?`).run(now(), job);
      finishTask(agent, task, false, `Could not start the cloud job: ${e.message}`);
    }
    push();
  }

  const activeJobs = (agentId) => q(`SELECT * FROM cloud_jobs WHERE agent_id=? AND status IN ('sending','sent','running')`).all(agentId);
  function refreshStatus(agentId, activity) {
    const n = activeJobs(agentId).length;
    setStatus(agentId, n ? 'working' : 'idle', n ? (activity || `${n} cloud job${n > 1 ? 's' : ''} running`) : '');
  }
  function finishTask(agent, task, ok, text) {
    const cur = getTask(task.id); if (!cur || !['running', 'queued'].includes(cur.status)) return;
    if (!ok) text = withHint(text);
    q('UPDATE tasks SET status=?, result=?, updated_at=? WHERE id=?').run(ok ? 'done' : 'failed', text, now(), task.id);
    pushTask(task.id);
    emit(agent.id, ok ? 'done' : 'failed', { task: task.id, text: String(text).slice(0, 4000) });
    if (ok) emit(agent.id, 'text', { text });
    routeResult(agent, getTask(task.id), !ok);
    refreshStatus(agent.id);
    // job done: once it has nothing else to do, the cloud worker leaves the flow
    setTimeout(() => {
      const a = getAgent(agent.id); if (!a || a.archived) return;
      const more = activeJobs(agent.id).length || q(`SELECT COUNT(*) n FROM tasks WHERE agent_id=? AND status IN ('queued','running')`).get(agent.id).n;
      if (!more) retireAgent(agent.id, { force: true });
    }, 2500);
  }
  function cancelForAgent(agentId) { // Codaly can't stop a cloud session; it just stops listening to it
    for (const j of activeJobs(agentId)) q(`UPDATE cloud_jobs SET status='cancelled', updated_at=? WHERE id=?`).run(now(), j.id);
    refreshStatus(agentId);
  }

  // ── the public inbox: only per-job, secret-protected endpoints
  const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  async function readJson(req, limit) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('too large'), { code: 413 }); chunks.push(c); }
    return n ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  }
  const lastProgress = new Map();
  const inbox = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/health') return send(res, 200, { ok: true, service: 'relay-cloud-inbox' });
      const m = url.pathname.match(/^\/j\/(cj_[0-9a-f]{12})\/([0-9a-f]{48})\/(progress|ask|answer|result|fail)$/);
      if (!m) return send(res, 404, { error: 'not found' });
      const job = q('SELECT * FROM cloud_jobs WHERE id=?').get(m[1]);
      if (!job || !safeEq(job.secret, m[2])) return send(res, 404, { error: 'not found' });
      if (!['sending', 'sent', 'running'].includes(job.status)) return send(res, 410, { error: 'This job is no longer active.' });
      const agent = getAgent(job.agent_id); const task = getTask(job.task_id);
      if (!agent || !task) return send(res, 410, { error: 'gone' });
      q(`UPDATE cloud_jobs SET status='running', last_seen=?, updated_at=? WHERE id=?`).run(now(), now(), job.id);
      const action = m[3];
      if (action === 'answer' && req.method === 'GET') {
        const a = q('SELECT status, answer FROM approvals WHERE id=? AND agent_id=?').get(url.searchParams.get('qid') || '', agent.id);
        return send(res, a ? 200 : 404, a || { error: 'unknown question' });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const b = await readJson(req, action === 'result' ? 30e6 : 64e3);
      if (action === 'progress') {
        // allow bursts, but cap a runaway loop at 30 updates a minute
        const recentP = (lastProgress.get(job.id) || []).filter((t) => now() - t < 60e3);
        if (recentP.length >= 30) return send(res, 200, { ok: true, throttled: true });
        recentP.push(now()); lastProgress.set(job.id, recentP);
        const text = String(b.text || '').slice(0, 400);
        emit(agent.id, 'tool', { name: '☁ progress', detail: text });
        refreshStatus(agent.id, `☁ ${text}`);
        return send(res, 200, { ok: true });
      }
      if (action === 'ask') {
        const r = createApproval(agent.id, { kind: 'question', tool: 'ask_user', input: { question: String(b.question || '').slice(0, 2000), job: job.id } });
        return send(res, 200, { qid: r.id });
      }
      if (action === 'fail') {
        q(`UPDATE cloud_jobs SET status='failed', updated_at=? WHERE id=?`).run(now(), job.id);
        finishTask(agent, task, false, `The cloud worker couldn't finish: ${String(b.error || 'no reason given').slice(0, 2000)}`);
        return send(res, 200, { ok: true });
      }
      if (action === 'result') {
        let text = String(b.text || '').slice(0, 200000);
        const files = Array.isArray(b.files) ? b.files.slice(0, 20) : [];
        if (files.length) {
          const dir = path.join(sharedDir(agent.workflow_id), 'cloud', job.id); fs.mkdirSync(dir, { recursive: true });
          let total = 0; const saved = [];
          for (const f of files) {
            const name = path.basename(String(f.name || 'file')).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
            const buf = Buffer.from(String(f.content_base64 || ''), 'base64'); total += buf.length; if (total > 20e6) break;
            fs.writeFileSync(path.join(dir, name), buf); saved.push(name);
          }
          if (saved.length) { text += `\n\n📎 Attached: ${saved.join(', ')}`; job.saved = saved; }
        }
        q(`UPDATE cloud_jobs SET status='done', updated_at=? WHERE id=?`).run(now(), job.id);
        if (job.saved?.length) attachFiles(agent, task, job.saved.map((n) => ({ rel: path.join('cloud', job.id, n), name: n })));
        finishTask(agent, task, true, text || '(empty result)');
        return send(res, 200, { ok: true });
      }
      send(res, 400, { error: 'bad request' });
    } catch (e) { send(res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'too large' : 'bad request' }); }
  });
  inbox.requestTimeout = 120000;
  inbox.listen(CLOUD_PORT, '127.0.0.1');

  // jobs that never check in, or go silent, are failed with a pointer to the session
  setInterval(() => {
    for (const j of q(`SELECT * FROM cloud_jobs WHERE status IN ('sent','running')`).all()) {
      const quiet = (now() - j.last_seen) / 60e3;
      const limit = j.status === 'sent' ? NO_CHECKIN_MIN : SILENT_FAIL_MIN;
      if (quiet < limit) continue;
      q(`UPDATE cloud_jobs SET status='failed', updated_at=? WHERE id=?`).run(now(), j.id);
      const agent = getAgent(j.agent_id); const task = getTask(j.task_id);
      if (agent && task) finishTask(agent, task, false, `${j.status === 'sent' ? 'The cloud job never checked in' : `The cloud job went quiet for ${Math.round(quiet)} minutes`}. It may be waiting for approval, have stopped, or be unable to use the routine's model (for example, that model's allowance is used up).${j.session_url ? ` Open the session: ${j.session_url}` : ''}`);
    }
  }, 60e3);

  // ── setup API (used by the wizard)
  function parseRoutine(s) { const m = String(s || '').match(/trig_[A-Za-z0-9]+/); return m ? m[0] : ''; }
  // Is this an address Anthropic's cloud can actually reach, and does it lead to our inbox?
  async function validatePublic(url) {
    let u; try { u = new URL(url); } catch { return 'That isn\'t a valid address.'; }
    if (ALLOW_LOCAL) return null;
    if (u.protocol !== 'https:') return 'Use an https:// address. Cloud jobs only call secure addresses.';
    if (isPrivateHost(u.hostname)) return `That's a local address, which the cloud can't reach. Use your public address${defaultPublic() ? `, e.g. ${defaultPublic()}` : ''}.`;
    if (u.port && u.port !== '443') return `Anthropic's cloud can only reach HTTPS on the standard port (443), and this address uses port ${u.port}. Use an address without a port number.`;
    if (u.hostname.endsWith('.ts.net')) {
      const fs_ = await funnelStatus(); const key = `${u.hostname}:${u.port || 443}`;
      if (!fs_ || fs_.error) return `Couldn't read Tailscale's Funnel status on this machine${fs_?.error ? `: ${fs_.error}` : '.'}`;
      if (!fs_.AllowFunnel?.[key]) return `That Tailscale address is private to your tailnet. Turn on Funnel for port ${u.port || 443} (button above) to make it public.`;
      const proxy = fs_.Web?.[key]?.Handlers?.['/']?.Proxy || '';
      if (!new RegExp(`(127\\.0\\.0\\.1|localhost):${CLOUD_PORT}/?$`).test(proxy)) return `Funnel on port ${u.port || 443} points to ${proxy || 'something else'}, not Codaly's inbox (127.0.0.1:${CLOUD_PORT}).`;
    }
    return null;
  }
  async function checkInbox(url) {
    url = url || cfg().publicUrl;
    const bad = await validatePublic(url); if (bad) return { ok: false, error: bad };
    try {
      const r = await fetch(`${String(url || cfg().publicUrl).replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(8000) });
      const j = await r.json().catch(() => ({}));
      return r.ok && j.service === 'relay-cloud-inbox' ? { ok: true } : { ok: false, error: `Something answered, but it isn't Codaly's inbox (HTTP ${r.status}).` };
    } catch (e) { return { ok: false, error: `Not reachable yet (${e.cause?.code || e.name}).` }; }
  }
  async function tryFunnel() {
    const host = (() => { try { return new URL(defaultPublic()).hostname; } catch { return ''; } })();
    const st = await funnelStatus(); const key = `${host}:${FUNNEL_PORT}`;
    const current = st?.Web?.[key]?.Handlers?.['/']?.Proxy || '';
    if (st?.AllowFunnel?.[key] && /:4790\/?$/.test(current)) { kvSet('cloud', { ...cfg(), publicUrl: defaultPublic() }); push(); return { ok: true, already: true, publicUrl: defaultPublic() }; }
    // never take over port 443 from another service (that would also make it public)
    if (current && !/:4790\/?$/.test(current)) return { ok: false, conflict: true, error: `Port 443 on this machine is already used by another service (${current}). Making it public would expose that service too. Free it first (tailscale serve --https=443 off), or use another HTTPS tunnel on port 443.` };
    const r = await new Promise((resolve) => tailscale(['funnel', '--bg', `--https=${FUNNEL_PORT}`, `http://127.0.0.1:${CLOUD_PORT}`], 20000, (err, stdout, stderr) => resolve({ err, out: String(stdout || '') + String(stderr || '') })));
    if (r.err) return { ok: false, needsSudo: /access denied|operator|permission|sudo/i.test(r.out + r.err.message), error: (r.out || r.err.message).trim().slice(0, 300) };
    // "no error" isn't proof: confirm Tailscale actually turned Funnel on before saying so
    const after = await funnelStatus();
    if (!(after?.AllowFunnel?.[key] && /:4790\/?$/.test(after?.Web?.[key]?.Handlers?.['/']?.Proxy || ''))) return { ok: false, error: `Tailscale didn't confirm Funnel is on. ${(r.out || after?.error || '').trim().slice(0, 300)}` };
    kvSet('cloud', { ...cfg(), publicUrl: defaultPublic() }); push();
    return { ok: true, publicUrl: defaultPublic() };
  }
  const routes = [
    ['POST', /^\/api\/cloud\/config$/, async (b) => {
      const c = cfg();
      const next = { ...c,
        routineId: b.routine !== undefined ? parseRoutine(b.routine) : c.routineId,
        token: b.token ? String(b.token).trim() : c.token,
        publicUrl: b.publicUrl !== undefined ? String(b.publicUrl).trim().replace(/\/$/, '') : c.publicUrl };
      if (b.routine !== undefined && !next.routineId) throw new Error('That doesn\'t look like a routine ID. It starts with "trig_" (you can paste the whole routine URL).');
      if (b.token && !/^sk-ant-/.test(next.token)) throw new Error('That doesn\'t look like a routine API token. It starts with "sk-ant-".');
      kvSet('cloud', next); push();
      return publicState();
    }],
    ['POST', /^\/api\/cloud\/check$/, async (b) => checkInbox(b.publicUrl)],
    ['POST', /^\/api\/cloud\/funnel$/, async () => tryFunnel()],
    ['POST', /^\/api\/cloud\/test$/, async () => {
      if (!enabled()) throw new Error('Finish the setup first.');
      // a temporary cloud worker for the test; it retires itself afterwards
      const tmp = createAgent({ name: 'Connection test', icon: '☁️', computer: 'cloud', kind: 'cloud', workflow_id: 'main', created_by: 'system', role: 'Checks the cloud connection' });
      const t = ctx.enqueue({ agent_id: tmp.id, from_id: 'user', title: 'Connection test',
        body: 'Connection test from Codaly. Report progress once with the text "connected", then send the single word "connected" as your result. Do nothing else.' });
      kvSet('cloud', { ...cfg(), lastTest: { task: t.id, at: now(), ok: null } }); push();
      return { task: t.id };
    }],
    ['DELETE', /^\/api\/cloud\/config$/, async () => { removeAgents(); kvSet('cloud', { publicUrl: cfg().publicUrl }); push(); return publicState(); }],
  ];
  // remember the outcome of the latest connection test
  function onTaskUpdate(t) {
    const c = cfg(); if (!c.lastTest || c.lastTest.task !== t.id || !['done', 'failed'].includes(t.status)) return;
    const ok = t.status === 'done' && /connected/i.test(t.result || '');
    kvSet('cloud', { ...c, lastTest: { ...c.lastTest, ok, msg: (ok ? t.result || '' : withHint(t.result || '')).slice(0, 700), done: now() } }); push();
  }

  setTimeout(retireIdle, 3000);
  return { dispatch, cancelForAgent, ensureAgents: () => {}, enabled, publicState, routes, onTaskUpdate, isCloud: (a) => a?.kind === 'cloud' };
}
