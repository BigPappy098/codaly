// Codaly: personal agent-team orchestrator.
// Every agent is a real, local Claude Code process (`claude -p`) running on your own plan.
// Agents work either on their own isolated computer (Docker desktop + browser) or directly on this machine.
// Personal use only: binds to localhost; remote access goes through Tailscale with an owner check.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createCloud } from './cloud.js';
import { createConnectors } from './connectors.js';
import { createProviders, CLAUDE_MODELS, isClaude } from './providers.js';
import { dirs, findClaude, findChrome, findTailscale, tsEnv, osLabel, macMajor, memAvailMB as platformMemMB, nodeCommand, nodeEnv } from './platform.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4777;
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE = findClaude();
const OS_LABEL = osLabel();
const MAX_AGENTS = Number(process.env.MAX_AGENTS) || 30;
const AGENT_MB = 450; // rough memory cost of one agent process
const COMPUTER_MB = { light: 300, desktop: 800 }; // rough cost of one awake computer, by mode (measured ~240 / ~760 MB)
const WS_IMAGE = process.env.WS_IMAGE || 'relay-workstation:1';
const APP_VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url))).version;
const MAX_DEPTH = 6;
const { data: DATA, workspaces: WORKSPACES } = dirs(ROOT);
const SHARED = path.join(WORKSPACES, '_shared');
const PW_MCP = path.join(ROOT, 'node_modules', '@playwright', 'mcp', 'cli.js');
const TOKEN = crypto.randomBytes(24).toString('hex');
for (const d of [DATA, WORKSPACES, SHARED]) fs.mkdirSync(d, { recursive: true });
// owner-only copy of this run's internal token, so local test scripts can act as an agent
try { fs.writeFileSync(path.join(DATA, 'internal.token'), TOKEN, { mode: 0o600 }); fs.chmodSync(path.join(DATA, 'internal.token'), 0o600); } catch {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, { timeout = 120000, encoding = 'utf8', env } = {}) => new Promise((resolve) =>
  execFile(cmd, args, { maxBuffer: 64e6, timeout, encoding, ...(env ? { env } : {}) }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr: String(stderr || err?.message || '') })));

// Browser for agents working on this machine: newest Playwright Chromium in the cache, headless.
const HOST_CHROME = findChrome();

// Only the machine owner's Tailscale login may use Codaly remotely.
let OWNER = process.env.RELAY_OWNER || null, REMOTE_URL = process.env.PUBLIC_URL || null;
{
  const r = await run(findTailscale(), ['status', '--json'], { timeout: 8000, env: tsEnv() });
  try {
    const j = JSON.parse(r.stdout);
    OWNER ||= j.User?.[j.Self?.UserID]?.LoginName || null;
    const dns = (j.Self?.DNSName || '').replace(/\.$/, '');
    REMOTE_URL ||= dns ? `https://${dns}:8446` : null;
  } catch {}
}

// ───────────────────────── storage ─────────────────────────
const db = new DatabaseSync(path.join(DATA, 'relay.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY, name TEXT, icon TEXT, hue INTEGER, role TEXT, instructions TEXT,
  model TEXT, parent_id TEXT, created_by TEXT, kind TEXT, autonomy TEXT, status TEXT,
  session_id TEXT, allowed_tools TEXT DEFAULT '[]', activity TEXT DEFAULT '',
  archived INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, from_id TEXT, type TEXT, title TEXT,
  body TEXT, status TEXT, result TEXT, parent_task INTEGER, depth INTEGER DEFAULT 0,
  created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, kind TEXT, data TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS ev_agent ON events(agent_id, id);
CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, agent_id TEXT, kind TEXT, tool TEXT, input TEXT, status TEXT,
  answer TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS schedules(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, task TEXT, every_min INTEGER, daily_at TEXT,
  once_at INTEGER, next_run INTEGER, last_run INTEGER, enabled INTEGER DEFAULT 1, created_by TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS workflows(
  id TEXT PRIMARY KEY, name TEXT, icon TEXT, hue INTEGER, archived INTEGER DEFAULT 0, sort INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS bridges(
  id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT, b TEXT, mode TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS templates(
  id TEXT PRIMARY KEY, name TEXT, description TEXT, icon TEXT, spec TEXT, builtin INTEGER DEFAULT 0, created_at INTEGER);
`);
try { db.exec(`ALTER TABLE agents ADD COLUMN workflow_id TEXT DEFAULT 'main'`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN files TEXT DEFAULT '[]'`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN attachments TEXT DEFAULT '[]'`); } catch {}
try { db.exec(`ALTER TABLE agents ADD COLUMN connectors TEXT DEFAULT '[]'`); } catch {}
try { db.exec(`ALTER TABLE agents ADD COLUMN effort TEXT DEFAULT ''`); } catch {}
if (!db.prepare("SELECT id FROM workflows WHERE id='main'").get()) db.prepare("INSERT INTO workflows(id,name,icon,hue,sort,created_at) VALUES('main','Main','♛',82,0,?)").run(Date.now());
try { db.exec(`ALTER TABLE agents ADD COLUMN workstation TEXT DEFAULT 'isolated'`); } catch {}
try { db.exec(`ALTER TABLE agents ADD COLUMN ws_mode TEXT DEFAULT 'light'`); } catch {}
if (!db.prepare("SELECT v FROM kv WHERE k='mig_chief_host'").get()) { db.prepare("UPDATE agents SET workstation='host' WHERE id='chief'").run(); db.prepare("INSERT INTO kv(k,v) VALUES('mig_chief_host','1')").run(); }

const q = (sql) => db.prepare(sql);
const now = () => Date.now();
const kvGet = (k, d) => { const r = q('SELECT v FROM kv WHERE k=?').get(k); return r ? JSON.parse(r.v) : d; };
const kvSet = (k, v) => q('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
const providers = createProviders({ kvGet, kvSet });
const connectors = createConnectors({ kvGet, kvSet, claudeBin: CLAUDE, cwd: WORKSPACES, env: { ...process.env, ANTHROPIC_API_KEY: '' } });
const pushConnectors = () => broadcast('connectors', connectors.publicState());
connectors.scanAccount().then(pushConnectors); setInterval(() => connectors.scanAccount().then(pushConnectors), 30 * 60e3);

// Everything adjustable from the dashboard's Settings panel.
const DEFAULT_SETTINGS = {
  paused: false,
  defaultModel: 'sonnet', defaultComputer: 'isolated', defaultComputerMode: 'light',
  fableFallback: 'opus', // used while Fable allowance is used up
  effortByModel: { haiku: '', sonnet: '', opus: '', fable: '' }, // reasoning level per model ('' = the model's recommended default)
  reserveMB: 700,        // memory always kept free for you
  maxParallel: 12,       // ceiling on agents running at once (memory decides below this)
  maxComputers: 8,       // ceiling on computers awake at once
  computerMemMB: 1200,   // memory cap per computer
  idleMinutes: 10,       // sleep a computer after this long idle
  throttle5h: 90,        // % of 5-hour usage where Codaly drops to one agent at a time
  throttleWeek: 97,      // same for the weekly limit
};
const SETTING_RANGES = { reserveMB: [300, 8000], maxParallel: [1, 20], maxComputers: [1, 12], computerMemMB: [512, 8192], idleMinutes: [1, 240], throttle5h: [10, 100], throttleWeek: [10, 100] };
let settings = { ...DEFAULT_SETTINGS, ...kvGet('settings', {}) };
// "fable" means: Fable while you have Fable allowance, otherwise settings.fableFallback until it resets.
const MODELS = CLAUDE_MODELS; // Claude family; other providers' models come from providers.catalog()
const validModel = (m) => CLAUDE_MODELS.includes(m) || providers.isAvailable(m);
let fableUntil = kvGet('fableUntil', 0);
const fableAvailable = () => now() >= fableUntil;
const effectiveModel = (m) => (m === 'fable' && !fableAvailable() ? settings.fableFallback : m);
function parseReset(text) {
  const M = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const m = text.match(/resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return now() + 3600e3;
  const d = new Date(); let h = Number(m[3]) % 12 + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  if (m[1] && M[m[1].toLowerCase()] !== undefined) { d.setMonth(M[m[1].toLowerCase()], Number(m[2])); }
  d.setHours(h, Number(m[4] || 0), 0, 0);
  if (d.getTime() <= now()) m[1] ? d.setFullYear(d.getFullYear() + 1) : d.setDate(d.getDate() + 1);
  return d.getTime();
}
const retried = new Set();
delete settings.maxConcurrent;
let rateLimit = kvGet('ratelimit', null);

const getAgent = (id) => q('SELECT * FROM agents WHERE id=?').get(id);
const listAgents = (all = false, wf = null) => q(`SELECT * FROM agents WHERE ${all ? '1' : 'archived=0'} ${wf ? 'AND workflow_id=?' : ''} ORDER BY created_at`).all(...(wf ? [wf] : []));
const getTask = (id) => q('SELECT * FROM tasks WHERE id=?').get(id);

// ── workflows: separate teams, each with its own Chief. Isolated unless bridged.
const getWf = (id) => q('SELECT * FROM workflows WHERE id=?').get(id);
const listWorkflows = () => q('SELECT * FROM workflows WHERE archived=0 ORDER BY sort, created_at').all();
const chiefOf = (wf) => (wf === 'main' ? 'chief' : `chief-${wf}`);
const wfOf = (agentOrId) => (typeof agentOrId === 'string' ? getAgent(agentOrId)?.workflow_id : agentOrId?.workflow_id) || 'main';
const sharedDir = (wf) => (wf === 'main' ? SHARED : path.join(WORKSPACES, `_shared-${wf}`));
const listBridges = () => q('SELECT * FROM bridges ORDER BY id').all();
// can a workflow send work to another? (bridge a→b, or a two-way bridge either way)
const canSend = (from, to) => listBridges().some((b) => (b.a === from && b.b === to) || (b.mode === 'two-way' && b.a === to && b.b === from));
const linkedWorkflows = (wf) => listWorkflows().filter((w) => w.id !== wf && canSend(wf, w.id));

// Local runs died with the restart, so requeue them. Cloud jobs keep running on Anthropic's side (their inbox
// endpoints survive restarts), so leave those alone or they'd be sent twice.
q(`UPDATE tasks SET status='queued' WHERE status='running' AND agent_id NOT IN (SELECT id FROM agents WHERE kind='cloud')`).run();
q(`UPDATE agents SET status='idle', activity='' WHERE status IN ('working','waiting')`).run();
q(`UPDATE approvals SET status='expired' WHERE status='pending'`).run();

// ───────────────────────── live stream (SSE) ─────────────────────────
const running = new Map();   // agentId -> { proc, taskId }
let cloud = null;            // optional cloud workers (cloud.js), set up below
const wsInfo = new Map();    // agentId -> { vnc, cdp, lastUsed }  (awake computers)
const wsState = new Map();   // agentId -> 'booting' | 'running' | 'sleeping'
const clients = new Set();
function broadcast(type, data) {
  const line = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(line);
}
function emit(agentId, kind, data) {
  const ts = now();
  const { lastInsertRowid } = q('INSERT INTO events(agent_id,kind,data,ts) VALUES(?,?,?,?)').run(agentId, kind, JSON.stringify(data), ts);
  broadcast('event', { id: Number(lastInsertRowid), agent_id: agentId, kind, data, ts });
}
const modelStatus = () => ({ fableAvailable: fableAvailable(), fableUntil, fallback: settings.fableFallback });
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
// an agent's own override wins; otherwise the user's preset for the model it's actually running on
// reasoning level only applies to Claude models
const effortFor = (a) => (isClaude(effectiveModel(a.model)) ? a.effort || settings.effortByModel?.[effectiveModel(a.model)] || '' : '');
const publicAgent = (a) => ({ ...a, effective_model: effectiveModel(a.model), effective_effort: effortFor(a), allowed_tools: JSON.parse(a.allowed_tools || '[]'), connectors: JSON.parse(a.connectors || '[]'), running: running.has(a.id),
  ws_status: a.workstation === 'isolated' ? (wsState.get(a.id) || 'none') : 'host' });
function pushAgent(id) { const a = getAgent(id); if (a) broadcast('agent', publicAgent(a)); }
function pushTask(id) { const t = getTask(id); if (t) { broadcast('task', t); cloud?.onTaskUpdate(t); } }

// ───────────────────────── workstations (isolated computers) ─────────────────────────
const cname = (id) => `relay-ws-${id}`;
const setWs = (id, st) => { if (st) wsState.set(id, st); else wsState.delete(id); pushAgent(id); };
async function wsPorts(id) {
  const r = await run('docker', ['port', cname(id)]);
  const m = {}; for (const l of r.stdout.split('\n')) { const x = l.match(/^(\d+)\/tcp -> [\d.]+:(\d+)/); if (x) m[x[1]] = Number(x[2]); }
  return { vnc: m['6080'], cdp: m['9223'] };
}
const booting = new Map();
function ensureWorkstation(id) {
  if (wsInfo.has(id)) { wsInfo.get(id).lastUsed = now(); return Promise.resolve(wsInfo.get(id)); }
  if (booting.has(id)) return booting.get(id);
  const p = (async () => {
    setWs(id, 'booting');
    const mode = getAgent(id)?.ws_mode === 'desktop' ? 'desktop' : 'light';
    let ins = await run('docker', ['inspect', '-f', '{{.State.Running}} {{index .Config.Labels "relay.mode"}}', cname(id)]);
    if (ins.code === 0 && (ins.stdout.trim().split(' ')[1] || 'desktop') !== mode) {
      await run('docker', ['rm', '-f', cname(id)]); // switch mode: the home volume (files, browser profile) is kept
      ins = { code: 1, stdout: '' };
    }
    if (ins.code !== 0) {
      const r = await run('docker', ['run', '-d', '--name', cname(id), '--hostname', id.slice(0, 40), '--label', 'relay=1', '--label', `relay.mode=${mode}`, '-e', `RELAY_MODE=${mode}`,
        '--memory', `${settings.computerMemMB}m`, '--shm-size', '256m', '--restart', 'no',
        '-e', `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}`,
        '-v', `${cname(id)}:/home/agent`, '-v', `${sharedDir(wfOf(id))}:/shared`,
        '-p', '127.0.0.1::6080', '-p', '127.0.0.1::9223', WS_IMAGE]);
      if (r.code) throw new Error(`Could not create computer: ${r.stderr.trim().slice(0, 300)}`);
    } else if (!ins.stdout.startsWith('true')) {
      const r = await run('docker', ['start', cname(id)]);
      if (r.code) throw new Error(`Could not wake computer: ${r.stderr.trim().slice(0, 300)}`);
    }
    const ports = await wsPorts(id);
    let ok = false;
    for (let i = 0; i < 80 && !ok; i++) { try { ok = (await fetch(`http://127.0.0.1:${ports.cdp}/json/version`)).ok; } catch {} if (!ok) await sleep(400); }
    if (!ok) throw new Error('Computer started but its browser did not come up.');
    const info = { ...ports, mode, lastUsed: now() };
    wsInfo.set(id, info); setWs(id, 'running');
    return info;
  })().catch((e) => { setWs(id, 'sleeping'); throw e; }).finally(() => booting.delete(id));
  booting.set(id, p);
  return p;
}
// ── automatic capacity: start work only while this machine has memory to spare ──
const memAvailMB = platformMemMB;
const recentStarts = [], recentBoots = []; // memory not yet visible right after a start
const recent = (arr, ms) => { while (arr.length && now() - (arr[0].at ?? arr[0]) > ms) arr.shift(); return arr.length; };
const pendingBootMB = () => { recent(recentBoots, 30000); return recentBoots.reduce((s, b) => s + b.mb, 0); };
function spareMB() { return memAvailMB() - settings.reserveMB - recent(recentStarts, 15000) * AGENT_MB - pendingBootMB(); }
function usageThrottled() {
  const w = rateLimit?.unifiedWindows || {};
  return (w.five_hour?.utilization ?? 0) * 100 >= settings.throttle5h || (w.seven_day?.utilization ?? 0) * 100 >= settings.throttleWeek;
}
function canStartAgent() {
  if (running.size === 0) return { ok: true };
  if (running.size >= settings.maxParallel) return { ok: false, why: 'max agents at once reached' };
  if (usageThrottled()) return { ok: false, why: 'plan usage is high: one at a time' };
  if (spareMB() < AGENT_MB) return { ok: false, why: 'low memory' };
  return { ok: true };
}
const modeOf = (id) => (getAgent(id)?.ws_mode === 'desktop' ? 'desktop' : 'light');
function canBootComputer(mode = 'light') {
  if (wsInfo.size + booting.size === 0) return true;
  return wsInfo.size + booting.size < settings.maxComputers && spareMB() >= COMPUTER_MB[mode];
}
// Switch an agent's computer between light (headless) and desktop. Files and browser logins are kept.
async function setComputerMode(id, mode) {
  mode = mode === 'desktop' ? 'desktop' : 'light';
  const a = getAgent(id); if (!a || a.ws_mode === mode) return false;
  q('UPDATE agents SET ws_mode=? WHERE id=?').run(mode, id);
  if (wsInfo.has(id) || wsState.get(id) === 'sleeping') {
    await closeBrowser(id); wsInfo.delete(id); screenCache.delete(id);
    await run('docker', ['stop', '-t', '10', cname(id)]); await run('docker', ['rm', '-f', cname(id)]); setWs(id, 'none');
  }
  pushAgent(id);
  emit(id, 'system', { text: mode === 'desktop' ? 'Computer switched to desktop: watchable, and you can take control.' : 'Computer switched to light: headless browser, about a third of the memory.' });
  return true;
}
let capacityWhy = '';
function capacity() {
  const free = Math.round(memAvailMB()), spare = spareMB();
  return { running: running.size, computers: wsInfo.size + booting.size, freeMB: free,
    room: Math.max(0, Math.min(settings.maxParallel - running.size, Math.floor(spare / AGENT_MB))),
    throttled: usageThrottled(), waiting: capacityWhy };
}
let lastFable = fableAvailable();
setInterval(() => { pump(); broadcast('capacity', capacity());
  if (fableAvailable() !== lastFable) { lastFable = fableAvailable(); broadcast('models', modelStatus()); for (const x of listAgents()) if (x.model === 'fable') pushAgent(x.id); }
}, 5000);

// Called the first time an agent actually touches its computer (browser or desktop tool).
async function acquireWorkstation(id) {
  for (let i = 0; !wsInfo.has(id) && !booting.has(id) && !canBootComputer(modeOf(id)); i++) {
    if (!freeAWorkstation() && i === 0) setStatus(id, 'working', 'Waiting for memory to boot its computer');
    if (i > 400) throw new Error('No computer became free in time.');
    await sleep(3000);
  }
  if (!wsInfo.has(id)) { setStatus(id, 'working', `Booting its ${modeOf(id)} computer…`); if (!booting.has(id)) recentBoots.push({ at: now(), mb: COMPUTER_MB[modeOf(id)] }); }
  const info = await ensureWorkstation(id);
  if (running.has(id)) setStatus(id, 'working', 'Computer ready');
  return info;
}
// Ask Chromium to close itself so it flushes cookies/logins to disk before the container stops.
async function closeBrowser(id) {
  const w = wsInfo.get(id); if (!w?.cdp) return;
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${w.cdp}/json/version`)).json();
    await new Promise((resolve) => {
      const ws = new WebSocket(webSocketDebuggerUrl); const t = setTimeout(resolve, 3000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      ws.onclose = ws.onerror = () => { clearTimeout(t); resolve(); };
    });
    await sleep(800);
  } catch {}
}
async function sleepWorkstation(id) {
  await closeBrowser(id);
  wsInfo.delete(id); screenCache.delete(id);
  await run('docker', ['stop', '-t', '10', cname(id)]);
  setWs(id, 'sleeping');
}
async function destroyWorkstation(id) {
  wsInfo.delete(id); screenCache.delete(id);
  await run('docker', ['rm', '-f', cname(id)]);
  await run('docker', ['volume', 'rm', cname(id)]);
  setWs(id, null);
}
async function syncWorkstations() {
  const r = await run('docker', ['ps', '-a', '--filter', 'label=relay=1', '--format', '{{.Names}} {{.State}}']);
  for (const line of r.stdout.trim().split('\n').filter(Boolean)) {
    const [name, state] = line.split(' '); const id = name.replace(/^relay-ws-/, '');
    if (!getAgent(id)) continue;
    if (state === 'running') { wsInfo.set(id, { ...(await wsPorts(id)), mode: modeOf(id), lastUsed: now() }); wsState.set(id, 'running'); }
    else wsState.set(id, 'sleeping');
  }
}
const awakeCount = () => wsInfo.size + booting.size;
function freeAWorkstation() {
  const idle = [...wsInfo.entries()].filter(([id]) => !running.has(id)).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
  if (idle) { sleepWorkstation(idle[0]).then(pump); return true; }
  return false;
}
setInterval(() => {
  for (const [id, info] of wsInfo) if (!running.has(id) && now() - info.lastUsed > settings.idleMinutes * 60e3) sleepWorkstation(id);
}, 60e3);

const screenCache = new Map();
async function cdpScreenshot(port, width) {
  let list; try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { return null; }
  const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://')); if (!page) return null;
  return new Promise((resolve) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl); let n = 0; const pending = {};
    const done = (v) => { clearTimeout(timer); try { ws.close(); } catch {} resolve(v); };
    const timer = setTimeout(() => done(null), 8000);
    const send = (method, params) => new Promise((r) => { const i = ++n; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending[m.id]) { pending[m.id](m); delete pending[m.id]; } };
    ws.onerror = () => done(null);
    ws.onopen = async () => {
      try {
        const v = (await send('Page.getLayoutMetrics')).result?.cssVisualViewport || {};
        const vw = v.clientWidth || 1440, vh = v.clientHeight || 900;
        const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60, clip: { x: v.pageX || 0, y: v.pageY || 0, width: vw, height: vh, scale: Math.min(1, width / vw) } });
        done(r.result?.data ? Buffer.from(r.result.data, 'base64') : null);
      } catch { done(null); }
    };
  });
}
async function screenshot(id, width = 560) {
  const c = screenCache.get(id);
  if (c && now() - c.at < 2500 && c.width === width) return c.buf;
  const w = wsInfo.get(id); if (!w) return null;
  let buf = null;
  if (w.mode === 'light') buf = await cdpScreenshot(w.cdp, width);
  else {
    const r = await run('docker', ['exec', '-u', 'agent', '-e', 'DISPLAY=:1', cname(id), 'import', '-window', 'root', '-resize', `${width}x`, '-quality', '60', 'jpg:-'], { encoding: 'buffer', timeout: 15000 });
    buf = r.code || !r.stdout?.length ? null : r.stdout;
  }
  if (buf) screenCache.set(id, { at: now(), buf, width });
  return buf;
}

// ───────────────────────── agents ─────────────────────────
const HUES = [195, 265, 330, 150, 25, 55, 290, 175, 0, 230, 110, 310];
function createAgent({ name, role, instructions = '', icon, model, kind = 'standing', autonomy = 'ask', workstation = settings.defaultComputer, ws_mode = settings.defaultComputerMode, computer, workflow_id = 'main', parent_id, created_by = 'user', id, connectors: grants = [] }) {
  if (!getWf(workflow_id) || getWf(workflow_id).archived) throw new Error('No such workflow');
  if (parent_id === undefined) parent_id = chiefOf(workflow_id);
  if (parent_id && wfOf(parent_id) !== workflow_id) throw new Error('An agent must report to someone in its own workflow.');
  if (computer === 'cloud') {
    if (!cloud?.enabled()) throw new Error('Cloud workers aren\'t set up. Use computer "light", "desktop" or "host" instead (the user can set up cloud workers in Settings).');
    workstation = 'cloud'; kind = 'cloud';
  }
  if (computer === 'host') workstation = 'host'; else if (computer === 'light' || computer === 'desktop') { workstation = 'isolated'; ws_mode = computer; }
  if (q('SELECT COUNT(*) n FROM agents WHERE archived=0').get().n >= MAX_AGENTS) throw new Error(`Team is at the ${MAX_AGENTS}-agent cap. Retire someone first.`);
  if (!name || !role) throw new Error('name and role are required');
  id = id || `${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'agent'}-${crypto.randomBytes(2).toString('hex')}`;
  const n = q('SELECT COUNT(*) n FROM agents').get().n;
  q(`INSERT INTO agents(id,name,icon,hue,role,instructions,model,parent_id,created_by,kind,autonomy,status,created_at,workstation,ws_mode,workflow_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, String(name).slice(0, 40), icon || '✦', HUES[n % HUES.length], String(role).slice(0, 200), instructions || '',
    validModel(model) ? model : settings.defaultModel, parent_id, created_by,
    kind === 'oneoff' ? 'oneoff' : kind === 'chief' ? 'chief' : kind === 'cloud' ? 'cloud' : 'standing', autonomy === 'trusted' ? 'trusted' : 'ask', 'idle', now(),
    workstation === 'host' ? 'host' : workstation === 'cloud' ? 'cloud' : 'isolated', ws_mode === 'desktop' ? 'desktop' : 'light', workflow_id);
  const okGrants = (Array.isArray(grants) ? grants : []).map(String).filter((g) => connectors.isEnabled(g));
  if (okGrants.length) q('UPDATE agents SET connectors=? WHERE id=?').run(JSON.stringify([...new Set(okGrants)]), id);
  fs.mkdirSync(path.join(WORKSPACES, id), { recursive: true });
  fs.mkdirSync(sharedDir(workflow_id), { recursive: true });
  const a = getAgent(id);
  broadcast('agent', publicAgent(a));
  if (created_by !== 'system') emit(parent_id || id, 'spawn', { child: id, name: a.name, by: created_by, workstation: a.workstation });
  return a;
}

if (!getAgent('chief')) {
  createAgent({ id: 'chief', name: 'Chief of Staff', icon: '♛', kind: 'chief', parent_id: null, created_by: 'system', model: 'sonnet', workstation: 'host',
    role: 'Runs your team: plans, builds agents, delegates, reports back.' });
}

const WF_HUES = [82, 195, 265, 330, 150, 25, 55, 290, 175];
const pushWorkflows = () => broadcast('workflows', { workflows: listWorkflows(), bridges: listBridges() });
const pushTemplates = () => broadcast('templates', listTemplates());
function createWorkflow({ name, icon, template_id }) {
  const tpl = template_id ? getTemplate(template_id) : null;
  if (template_id && !tpl) throw new Error('No such template');
  name = String(name || tpl?.name || 'New workflow').slice(0, 40);
  const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'wf'}-${crypto.randomBytes(2).toString('hex')}`;
  const n = q('SELECT COUNT(*) n FROM workflows').get().n;
  q('INSERT INTO workflows(id,name,icon,hue,sort,created_at) VALUES(?,?,?,?,?,?)').run(id, name, icon || tpl?.icon || '✦', WF_HUES[n % WF_HUES.length], n, now());
  fs.mkdirSync(sharedDir(id), { recursive: true });
  const spec = tpl ? JSON.parse(tpl.spec) : {};
  const mainChief = getAgent('chief');
  createAgent({ id: chiefOf(id), name: 'Chief of Staff', icon: '♛', kind: 'chief', parent_id: null, created_by: 'system', workflow_id: id, workstation: 'host',
    model: spec.chief?.model || mainChief?.model || settings.defaultModel, autonomy: spec.chief?.autonomy || 'ask', instructions: spec.chief?.instructions || '',
    role: `Runs the ${name} workflow: plans, builds agents, delegates, reports back.` });
  cloud?.ensureAgents();
  const ids = { chief: chiefOf(id) };
  for (const s of spec.agents || []) {
    const a = createAgent({ name: s.name, role: s.role, instructions: s.instructions, icon: s.icon, model: s.model, kind: s.kind === 'oneoff' ? 'oneoff' : 'standing',
      autonomy: s.autonomy, computer: s.computer, workflow_id: id, parent_id: ids[s.parent] || ids.chief, created_by: 'template' });
    ids[s.key] = a.id;
  }
  for (const s of spec.schedules || []) if (ids[s.agent]) try { createSchedule({ agent_id: ids[s.agent], task: s.task, every_minutes: s.every_min, daily_at: s.daily_at, created_by: 'template' }); } catch {}
  pushWorkflows();
  return getWf(id);
}
function deleteWorkflow(id) {
  if (id === 'main') throw new Error('The Main workflow cannot be deleted.');
  if (!getWf(id)) throw new Error('No such workflow');
  for (const a of listAgents(false, id)) retireAgent(a.id, { force: true });
  q('DELETE FROM bridges WHERE a=? OR b=?').run(id, id);
  q('UPDATE workflows SET archived=1 WHERE id=?').run(id);
  pushWorkflows();
}

// ── templates: a saved team you can start new workflows from
const getTemplate = (id) => q('SELECT * FROM templates WHERE id=?').get(id);
const listTemplates = () => q('SELECT id,name,description,icon,builtin,spec,created_at FROM templates ORDER BY builtin DESC, created_at').all()
  .map((t) => { const s = JSON.parse(t.spec); return { ...t, spec: undefined, agents: (s.agents || []).map((a) => ({ name: a.name, icon: a.icon, computer: a.computer })) }; });
const computerOf = (a) => (a.workstation === 'host' ? 'host' : a.ws_mode === 'desktop' ? 'desktop' : 'light');
function saveTemplate(wf, { name, description, icon }) {
  const w = getWf(wf); if (!w) throw new Error('No such workflow');
  const chief = getAgent(chiefOf(wf));
  const members = listAgents(false, wf).filter((a) => a.kind === 'standing');
  const keep = new Set(members.map((a) => a.id));
  const spec = {
    chief: { model: chief?.model, autonomy: chief?.autonomy, instructions: chief?.instructions || '' },
    agents: members.map((a) => ({ key: a.id, name: a.name, icon: a.icon, role: a.role, instructions: a.instructions, model: a.model, kind: a.kind,
      computer: computerOf(a), autonomy: a.autonomy, parent: keep.has(a.parent_id) ? a.parent_id : 'chief' })),
    schedules: q('SELECT * FROM schedules WHERE enabled=1').all().filter((s) => keep.has(s.agent_id)).map((s) => ({ agent: s.agent_id, task: s.task, every_min: s.every_min, daily_at: s.daily_at })),
  };
  const id = `tpl-${crypto.randomBytes(3).toString('hex')}`;
  q('INSERT INTO templates(id,name,description,icon,spec,builtin,created_at) VALUES(?,?,?,?,?,0,?)').run(id, String(name || w.name).slice(0, 40), String(description || '').slice(0, 200), icon || w.icon, JSON.stringify(spec), now());
  pushTemplates();
  return getTemplate(id);
}
// starter templates (added once)
if (!kvGet('seed_templates', false)) {
  const seed = (id, name, icon, description, spec) => q('INSERT OR IGNORE INTO templates(id,name,description,icon,spec,builtin,created_at) VALUES(?,?,?,?,?,1,?)').run(id, name, description, icon, JSON.stringify(spec), now());
  seed('tpl-research', 'Research squad', '🔬', 'Researcher digs in, Fact-checker verifies, Writer turns it into a clean report in the shared folder.', { agents: [
    { key: 'r', name: 'Researcher', icon: '🔭', role: 'Finds, compares and cites sources on the web', model: 'sonnet', computer: 'light', kind: 'standing' },
    { key: 'f', name: 'Fact-checker', icon: '🧐', role: 'Verifies claims and numbers against primary sources', model: 'haiku', computer: 'light', kind: 'standing' },
    { key: 'w', name: 'Writer', icon: '✍️', role: 'Writes clear reports and saves them to the shared folder', model: 'sonnet', computer: 'light', kind: 'standing' }] });
  seed('tpl-web', 'Web operator', '🧭', 'An operator with a full desktop for hands-on website work (forms, dashboards, bookings), with a scout for quick lookups.', { agents: [
    { key: 'o', name: 'Operator', icon: '🖱️', role: 'Operates real websites hands-on and asks before anything irreversible', model: 'sonnet', computer: 'desktop', kind: 'standing' },
    { key: 's', name: 'Scout', icon: '🔎', role: 'Fast lookups and link-finding', model: 'haiku', computer: 'light', kind: 'standing' }] });
  seed('tpl-blank', 'Blank', '✦', 'Just a Chief. It builds whatever team the work needs.', { agents: [] });
  kvSet('seed_templates', true);
}

function retireAgent(id, { force = false } = {}) {
  const a = getAgent(id);
  if (!a) throw new Error('No such agent');
  if (a.kind === 'chief' && !force) throw new Error('A workflow\'s Chief cannot be retired. Delete the workflow instead.');
  stopAgent(id);
  q(`UPDATE tasks SET status='cancelled', updated_at=? WHERE agent_id=? AND status='queued'`).run(now(), id);
  q(`UPDATE schedules SET enabled=0 WHERE agent_id=?`).run(id);
  const fallback = a.parent_id || chiefOf(a.workflow_id);
  q('UPDATE agents SET parent_id=? WHERE parent_id=?').run(fallback, id);
  q(`UPDATE agents SET archived=1, status='retired' WHERE id=?`).run(id);
  for (const c of q('SELECT id FROM agents WHERE parent_id=?').all(fallback)) pushAgent(c.id);
  if (a.workstation === 'isolated') destroyWorkstation(id);
  pushAgent(id); broadcast('schedules', listSchedules());
}

function systemPrompt(a) {
  const wf = getWf(a.workflow_id) || { id: 'main', name: 'Main' }; const SHARED = sharedDir(wf.id);
  const links = linkedWorkflows(wf.id);
  const team = listAgents(false, wf.id).map((x) => `  - ${x.id}: ${x.icon} ${x.name} [${x.workstation}] — ${x.role}${x.id === a.id ? ' (you)' : ''}`).join('\n');
  const manager = a.parent_id ? getAgent(a.parent_id) : null;
  const computer = a.workstation === 'isolated' ? `
YOUR COMPUTER: you have your own isolated Linux computer (Debian, Chromium, Python, Node, git, ffmpeg; user "agent" with passwordless sudo, apt works). It is currently in ${a.ws_mode === 'desktop' ? 'DESKTOP mode: a full 1440x900 desktop the user can watch and take over' : 'LIGHT mode: headless Chromium with no desktop, which uses far less memory'}.
- Websites: use the mcp__browser__* tools (browser_navigate, browser_snapshot, browser_click, browser_type, browser_fill_form, browser_take_screenshot, browser_tabs…). They drive the Chromium on your computer, and logins persist there.
- Anything else: mcp__workstation__shell / read_file / write_file.${a.ws_mode === 'desktop' ? ' GUI apps: mcp__workstation__screenshot + click / type / key / scroll / launch. When you no longer need the desktop, call mcp__workstation__use_light to free memory.' : ' Desktop tools (screenshot/click/type/key/scroll/launch) need DESKTOP mode: call mcp__workstation__use_desktop only if you must operate a GUI app or the user needs to watch or log in. Files and browser logins are kept, but your browser session restarts.'}
- Your home (/home/agent) persists between tasks. /shared is a folder shared with the whole team and the user (on the user's machine it is ${SHARED}).
- You cannot access the user's own machine or files except through /shared. Your built-in file and shell tools are disabled. Use the workstation tools.
- The computer sleeps when you're idle and wakes on your next task. Running programs stop then, but files remain.` : `
YOUR COMPUTER: you work directly on the user's real machine (${OS_LABEL}), in your workspace directory. Treat it with care: it holds the user's real files and services.
- Use your normal tools (Read, Edit, Bash…). Risky ones may need the user's approval.
- Websites: use the mcp__browser__* tools (a headless Chromium with its own profile).
- Team shared folder: ${SHARED}.`;
  const common = `
You are part of "Codaly", a personal team of AI agents working for one human (the user). Each agent is its own Claude Code session. The user watches everything live on a dashboard.
You belong to the "${wf.name}" workflow. Workflows are separate teams: you can only see and work with agents in your own workflow.
${computer}

TEAM TOOLS (mcp__team__*): list_agents, create_agent, delegate_task, ask_user, share_file, retire_agent, schedule_task, list_schedules, cancel_schedule.
- delegate_task is asynchronous. The result arrives later as a new message starting with "[Result from ...]". After delegating, end your turn instead of waiting.
- Other agents cannot see your conversation, so write self-contained task instructions. Put files to hand over in the shared folder.
- The shared folder has a different path depending on the agent's computer: agents on light/desktop computers see it as /shared, cloud workers can't see it at all (they send files back instead), and agents on the host see it as ${SHARED}. When you tell an agent where to save or read a file, use the path for ITS computer (e.g. "save it to /shared/report.md" for a light agent).
- Files your teammates share already appear in the user's chat. Don't share them again; just refer to them.
- ALWAYS use ask_user before spending money, buying, paying, sending messages or emails as the user, posting publicly, deleting important data, or entering passwords or payment details. If a site needs the user to log in, ask_user and tell them to log in by taking control of your screen in the dashboard.
- When you produce a deliverable FILE (report, spreadsheet, image, PDF, web page, code), call share_file with its path so it appears as a card in the user's chat. Don't make the user go looking for it.
- If an action is denied, adapt instead of retrying the same thing.
- Your final message in a turn is your answer to whoever gave you the task. Make it clear and complete, without filler.

Current team (${wf.name} workflow):
${team}`;
  if (a.kind === 'chief') {
    return `${common}

You are the CHIEF OF STAFF. The user talks to you directly. Your job:
1. Understand what the user wants. Handle quick things yourself.
2. For bigger or parallel work, build the team you need: create specialist agents with create_agent (reuse existing ones first), then delegate_task to them. Run independent work in parallel: create all the agents you need, then issue every independent delegate_task call together in ONE message (parallel tool calls), not one per turn, so they all start at the same moment.
   Pick each agent's computer with create_agent's "computer": "light" (default: its own sandboxed computer with a headless browser; best for web work, research and code), "desktop" (the same, plus a full desktop the user can watch; only for GUI apps, or when the user must log in or watch), or "host" (the user's real machine; only when the job needs the user's local files, apps or services).
   Agents and computers share this machine's memory. Codaly runs as many as fit and queues the rest, so a few capable agents beat many.
3. For recurring work ("every morning…", "check weekly…"), use schedule_task.
${cloud?.enabled() ? `   ☁ CLOUD: for heavy, long or parallel self-contained work (big research sweeps, scraping, data crunching, builds), create an agent with create_agent computer: "cloud" (give it a name for the job, e.g. "Vacuum research") and delegate_task to it. It runs on Anthropic's cloud (4 CPU, 16 GB, Chrome, full internet) instead of this machine, starts fresh (no memory), can't see your team or the user's files, and retires itself when its job is done. Give complete instructions and say which files to send back. Several can run at once (limit ${cloud.publicState().firesPerHour} jobs/hour). Its usage counts against the user's plan. Don't create one unless the work needs it.` : ''}
${links.length ? `   BRIDGES: you can hand work to these other workflows' Chiefs with mcp__team__message_workflow (asynchronous; the result comes back to you like a delegated task):\n${links.map((w) => `     - ${w.id}: ${w.icon} ${w.name}`).join('\n')}\n   Use them when the work belongs to that workflow. Don't use them for things your own team can do.` : '   This workflow has no bridges to other workflows, so it works alone.'}
4. When results come back, check them, combine them, and give the user a crisp report.
5. Keep the team lean: use kind "oneoff" for single jobs, and retire agents that are no longer useful. Choosing each agent's model and computer is your call, based on the job. Models available (pass the id as create_agent's "model"):
${providers.catalog().map((m) => `     - "${m.id}": ${m.label}, ${m.use === 'limited' ? `LIMITED by the user: ${m.userNote || 'use only where clearly appropriate'}` : m.userNote ? `${m.userNote} (use for anything)` : `${m.note} (use for anything)`}`).join('\n')}
   Respect each model's limits and notes. Weigh capability, speed and cost for each job. You don't set reasoning effort: the user's per-model reasoning settings apply automatically. All agents share the user's usage limits.
${connectorNote(a)}${a.instructions ? `\nStanding instructions from the user:\n${a.instructions}` : ''}`;
  }
  return `${common}

You are "${a.name}" ${a.icon}. Your role: ${a.role}
You report to: ${manager ? `${manager.name} (${manager.id})` : 'the user'}.
${a.kind === 'oneoff' ? 'You are a one-off agent: finish your task thoroughly, then you will be retired.' : 'You are a standing specialist: you keep your memory between tasks.'}
You may create helper agents or delegate to teammates when that clearly helps, but don't over-delegate.
${connectorNote(a)}${a.instructions ? `\nStanding instructions:\n${a.instructions}` : ''}`;
}

// ───────────────────────── schedules ─────────────────────────
function nextRun(s, from = now()) {
  if (s.every_min) return from + Math.max(5, s.every_min) * 60e3;
  if (s.daily_at) {
    const [h, m] = s.daily_at.split(':').map(Number); const d = new Date(from); d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return s.once_at;
}
const schedLabel = (s) => (s.every_min ? `every ${s.every_min} min` : s.daily_at ? `daily at ${s.daily_at}` : `once at ${new Date(s.once_at).toLocaleString()}`);
const listSchedules = () => q('SELECT * FROM schedules WHERE enabled=1 ORDER BY next_run').all().map((s) => ({ ...s, label: schedLabel(s) }));
function createSchedule({ agent_id, task, every_minutes, daily_at, once_at, created_by }) {
  const a = getAgent(agent_id); if (!a || a.archived) throw new Error('No such agent');
  if (!task) throw new Error('task is required');
  const s = { every_min: every_minutes ? Math.max(5, Math.round(every_minutes)) : null,
    daily_at: !every_minutes && daily_at && /^\d{1,2}:\d{2}$/.test(daily_at) ? daily_at.padStart(5, '0') : null,
    once_at: !every_minutes && !daily_at && once_at ? Date.parse(once_at) : null };
  if (!s.every_min && !s.daily_at && !(s.once_at > 0)) throw new Error('Give every_minutes, daily_at "HH:MM", or a valid once_at date.');
  const next = nextRun(s);
  const { lastInsertRowid } = q(`INSERT INTO schedules(agent_id,task,every_min,daily_at,once_at,next_run,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(agent_id, task, s.every_min, s.daily_at, s.once_at, next, created_by, now());
  broadcast('schedules', listSchedules());
  return listSchedules().find((x) => x.id === Number(lastInsertRowid));
}
setInterval(() => {
  for (const s of q('SELECT * FROM schedules WHERE enabled=1 AND next_run<=?').all(now())) {
    const a = getAgent(s.agent_id);
    if (!a || a.archived) { q('UPDATE schedules SET enabled=0 WHERE id=?').run(s.id); continue; }
    try { enqueue({ agent_id: s.agent_id, from_id: 'scheduler', title: `⏰ ${s.task}`, body: `[Scheduled task #${s.id}, ${schedLabel(s)}]\n${s.task}` }); } catch {}
    if (s.once_at) q('UPDATE schedules SET enabled=0, last_run=? WHERE id=?').run(now(), s.id);
    else q('UPDATE schedules SET last_run=?, next_run=? WHERE id=?').run(now(), nextRun(s), s.id);
  }
  broadcast('schedules', listSchedules());
}, 20e3);

// ───────────────────────── tasks & scheduling ─────────────────────────
function enqueue({ agent_id, from_id, type = 'task', title, body, parent_task = null, depth = 0, attachments = [] }) {
  const a = getAgent(agent_id);
  if (!a || a.archived) throw new Error(`Agent ${agent_id} not found or retired`);
  if (depth > MAX_DEPTH) throw new Error('Delegation chain too deep. Do the work yourself or report back.');
  const t = now();
  const { lastInsertRowid } = q(`INSERT INTO tasks(agent_id,from_id,type,title,body,status,parent_task,depth,created_at,updated_at,attachments)
     VALUES(?,?,?,?,?,'queued',?,?,?,?,?)`).run(agent_id, from_id, type, (title || body || attachments.map((f) => f.name).join(', ')).slice(0, 90), body, parent_task, depth, t, t, JSON.stringify(attachments));
  const id = Number(lastInsertRowid);
  pushTask(id);
  if (getAgent(from_id)) broadcast('flow', { from: from_id, to: agent_id, type, task: id });
  setImmediate(pump);
  return getTask(id);
}

function pump() {
  if (settings.paused) return;
  const queued = q(`SELECT t.* FROM tasks t JOIN agents a ON a.id=t.agent_id
      WHERE t.status='queued' AND a.archived=0 ORDER BY (t.type='report') DESC, t.id`).all();
  for (const t of queued) {
    const ag = getAgent(t.agent_id);
    if (ag?.kind === 'cloud') { if (cloud) cloud.dispatch(ag, t); continue; }
    const can = canStartAgent();
    if (!can.ok) { capacityWhy = can.why; break; }
    capacityWhy = '';
    if (running.has(t.agent_id)) continue;
    recentStarts.push(now());
    startRun(getAgent(t.agent_id), t);
  }
}

function setStatus(id, status, activity) {
  if (activity !== undefined) q('UPDATE agents SET status=?, activity=? WHERE id=?').run(status, String(activity).slice(0, 160), id);
  else q('UPDATE agents SET status=? WHERE id=?').run(status, id);
  pushAgent(id);
}

function summarizeTool(name, input = {}) {
  const pick = input.command || input.query || input.url || input.file_path || input.path || input.pattern || input.element || input.text || input.keys || input.description || input.prompt || input.task || input.question || input.name;
  const short = (pick ? String(pick) : JSON.stringify(input)).replace(/\s+/g, ' ').slice(0, 140);
  return { name: name.replace(/^mcp__team__/, '').replace(/^mcp__workstation__/, '🖥 ').replace(/^mcp__browser__browser_/, '🌐 ').replace(/^mcp__/, ''), detail: short };
}

// A report run belongs to the manager's own task that handed out the work (its "anchor").
function anchorOf(t) {
  for (let i = 0; t && t.type === 'report' && i < 12; i++) {
    const child = t.parent_task ? getTask(t.parent_task) : null;
    const orig = child?.parent_task ? getTask(child.parent_task) : null;
    if (!orig || orig.agent_id !== t.agent_id) return t;
    t = orig;
  }
  return t;
}
const pendingChildren = (taskId) => q(`SELECT COUNT(*) n FROM tasks WHERE parent_task=? AND type='task' AND status IN ('queued','running','waiting')`).get(taskId).n;
// A run ended. If its task still has delegated work out, it waits; otherwise its result goes up the chain.
function settleRun(agent, cur, failed, result) {
  const anchor = anchorOf(cur);
  const open = ['running', 'waiting'].includes(anchor.status) || anchor.id === cur.id;
  const waiting = !failed && open && pendingChildren(anchor.id) > 0;
  q('UPDATE tasks SET status=?, result=?, updated_at=? WHERE id=?').run(waiting && anchor.id === cur.id ? 'waiting' : failed ? 'failed' : 'done', result, now(), cur.id);
  pushTask(cur.id);
  if (anchor.id !== cur.id && open) {
    q('UPDATE tasks SET status=?, result=?, updated_at=? WHERE id=?').run(waiting ? 'waiting' : failed ? 'failed' : 'done', result, now(), anchor.id);
    pushTask(anchor.id);
  }
  const n = waiting ? pendingChildren(anchor.id) : 0;
  emit(agent.id, waiting ? 'waiting' : failed ? 'failed' : 'done', { task: anchor.id, text: waiting ? `Waiting on ${n} delegated task${n > 1 ? 's' : ''}` : String(result).slice(0, 4000) });
  if (!waiting && open) routeResult(agent, getTask(anchor.id), failed);
}
// safety net: a task left waiting with nothing outstanding (e.g. a delegated task was cancelled) settles on its own
setInterval(() => {
  for (const t of q(`SELECT * FROM tasks WHERE status='waiting'`).all()) {
    if (pendingChildren(t.id) || running.has(t.agent_id) || q(`SELECT COUNT(*) n FROM tasks WHERE agent_id=? AND type='report' AND status IN ('queued','running')`).get(t.agent_id).n) continue;
    const agent = getAgent(t.agent_id); if (!agent) continue;
    q(`UPDATE tasks SET status='done', updated_at=? WHERE id=?`).run(now(), t.id); pushTask(t.id);
    emit(agent.id, 'done', { task: t.id, text: t.result || '' });
    routeResult(agent, getTask(t.id), false);
  }
}, 60e3);

function failTask(agent, task, msg) {
  running.delete(agent.id);
  q('UPDATE tasks SET status=?, result=?, updated_at=? WHERE id=?').run('failed', msg, now(), task.id);
  pushTask(task.id); emit(agent.id, 'failed', { task: task.id, text: msg });
  routeResult(agent, getTask(task.id), true);
  setStatus(agent.id, 'error', msg.slice(0, 120));
  pump();
}

async function startRun(agent, task) {
  running.set(agent.id, { proc: null, taskId: task.id });
  q(`UPDATE tasks SET status='running', updated_at=? WHERE id=?`).run(now(), task.id);
  pushTask(task.id);
  const fromLabel = task.from_id === 'user' ? 'the user' : task.from_id === 'scheduler' ? 'the scheduler' : (() => { const f = getAgent(task.from_id); return f ? `${f.name} (${f.id})` : task.from_id; })();
  const attachments = JSON.parse(task.attachments || '[]');
  if (!retried.delete(task.id)) emit(agent.id, task.from_id === 'user' ? 'user_msg' : task.type === 'report' ? 'report_in' : 'task_in', { task: task.id, from: task.from_id, text: task.body, ...(attachments.length ? { files: attachments, wf: agent.workflow_id || 'main' } : {}) });

  const cwd = path.join(WORKSPACES, agent.id);
  fs.mkdirSync(cwd, { recursive: true });
  const mcp = { mcpServers: { team: { type: 'stdio', command: nodeCommand, args: [path.join(ROOT, 'mcp-team.js')],
    env: { ...nodeEnv, RELAY_URL: `http://127.0.0.1:${PORT}`, RELAY_TOKEN: TOKEN, RELAY_AGENT_ID: agent.id } } } };
  let allowed = ['mcp__team', 'WebSearch', 'WebFetch', 'TodoWrite', 'Task'];
  let disallowed = [];

  if (agent.workstation === 'isolated') {
    // The computer boots lazily: on the first browser call (via the /cdp proxy) or desktop tool call.
    mcp.mcpServers.workstation = { type: 'stdio', command: nodeCommand, args: [path.join(ROOT, 'mcp-workstation.js')],
      env: { ...nodeEnv, RELAY_CONTAINER: cname(agent.id), RELAY_URL: `http://127.0.0.1:${PORT}`, RELAY_TOKEN: TOKEN, RELAY_AGENT_ID: agent.id } };
    mcp.mcpServers.browser = { type: 'stdio', command: nodeCommand, args: [PW_MCP, '--cdp-endpoint', `http://127.0.0.1:${PORT}/cdp/${TOKEN}/${agent.id}`, '--output-dir', path.join(cwd, 'browser-output')], env: { ...nodeEnv } };
    allowed.push('mcp__workstation', 'mcp__browser'); // sandboxed: no approvals needed inside its own computer
    disallowed = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep'];
  } else {
    if (HOST_CHROME) mcp.mcpServers.browser = { type: 'stdio', command: nodeCommand, args: [PW_MCP, '--headless', '--executable-path', HOST_CHROME, '--user-data-dir', path.join(cwd, '.browser'), '--output-dir', path.join(cwd, 'browser-output')], env: { ...nodeEnv } };
    allowed.push('mcp__browser', `Read(/${cwd}/**)`, `Read(/${sharedDir(agent.workflow_id)}/**)`,
      `Edit(/${cwd}/**)`, `Edit(/${sharedDir(agent.workflow_id)}/**)`); // writing their own files needs no approval
    if (agent.autonomy === 'trusted') allowed.push('Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'NotebookEdit');
  }
  allowed.push(...JSON.parse(agent.allowed_tools || '[]'));

  const runModel = effectiveModel(agent.model);
  let setup; try { setup = providers.runSetup(runModel); } catch (e) { return failTask(agent, task, e.message); }
  if (setup.gateway) disallowed = [...disallowed, 'WebSearch']; // Anthropic's server-side web search isn't available through other providers
  // connectors: the Chief gets every one that's on; others only what they were given. Account connectors are switched off unless granted.
  const conn = connectors.forAgent(agent, { gateway: !!setup.gateway });
  Object.assign(mcp.mcpServers, conn.mcpServers); allowed.push(...conn.allow); disallowed = [...disallowed, ...conn.deny];
  const prompt = task.type === 'report' ? task.body : `[Task #${task.id} from ${fromLabel}]\n${task.body}`;
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', setup.model,
    '--permission-mode', 'default',
    '--append-system-prompt', systemPrompt(agent),
    '--mcp-config', JSON.stringify(mcp),
    '--permission-prompt-tool', 'mcp__team__approve',
    '--allowedTools', allowed.join(','),
    ...(disallowed.length ? ['--disallowedTools', disallowed.join(',')] : []),
    ...(agent.workstation === 'host' ? ['--add-dir', sharedDir(agent.workflow_id)] : []),
    ...(conn.strict ? ['--strict-mcp-config'] : []),
  ];
  const effort = setup.gateway ? '' : effortFor(agent); if (effort) args.push('--effort', effort);
  if (agent.session_id) args.push('--resume', agent.session_id);

  const proc = spawn(CLAUDE, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...setup.env, MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000), CLAUDE_CODE_ENTRYPOINT: 'relay' } });
  proc.stdin.on('error', () => {});
  const rs = { proc, taskId: task.id, open: true, gateway: !!setup.gateway, lastInject: 0, endTimer: null };
  // input stays open while the agent works: follow-up messages are injected into this same run (see injectMessage)
  rs.send = (text, files) => { if (!rs.open) return false; try { proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(agent, text, files, rs.gateway) } }) + '\n'); return true; } catch { return false; } };
  rs.finish = () => { if (!rs.open) return; rs.open = false; try { proc.stdin.end(); } catch {} };
  rs.send(prompt, attachments);
  running.set(agent.id, rs);
  setStatus(agent.id, 'working', task.type === 'report' ? 'Reviewing a result' : `Task #${task.id}: ${task.title}`);

  let finalText = '', isError = false, stderr = '';
  const touch = () => { const w = wsInfo.get(agent.id); if (w) w.lastUsed = now(); };
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    touch();
    if (rs.endTimer && m.type !== 'result') { clearTimeout(rs.endTimer); rs.endTimer = null; } // another turn started (a follow-up)
    const sub = !!m.parent_tool_use_id;
    if (m.type === 'system' && m.subtype === 'init' && m.session_id) {
      q('UPDATE agents SET session_id=? WHERE id=?').run(m.session_id, agent.id);
    } else if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type === 'text' && c.text.trim() && !(runModel === 'fable' && /hit your fable limit/i.test(c.text))) emit(agent.id, 'text', { text: c.text, sub });
        if (c.type === 'tool_use') {
          if (c.name === 'mcp__team__delegate_task' || c.name === 'mcp__team__create_agent') continue;
          const s = summarizeTool(c.name, c.input);
          emit(agent.id, 'tool', { ...s, sub });
          setStatus(agent.id, 'working', `${s.name} · ${s.detail}`);
        }
      }
    } else if (m.type === 'user') {
      for (const c of m.message?.content || []) {
        if (c.type === 'tool_result' && c.is_error) {
          const text = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join(' ') : String(c.content || '');
          emit(agent.id, 'tool_error', { text: text.slice(0, 300), sub });
        }
      }
    } else if (m.type === 'rate_limit_event' && m.rate_limit_info) {
      rateLimit = { ...m.rate_limit_info, at: now() }; kvSet('ratelimit', rateLimit); broadcast('ratelimit', rateLimit);
    } else if (m.type === 'result') {
      finalText = m.result || ''; isError = !!m.is_error;
      if (m.session_id) q('UPDATE agents SET session_id=? WHERE id=?').run(m.session_id, agent.id);
      // done, unless a follow-up just arrived and is about to start another turn
      clearTimeout(rs.endTimer); rs.endTimer = setTimeout(rs.finish, now() - rs.lastInject < 15000 ? 6000 : 400);
    }
  });
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  proc.on('error', (e) => { stderr += e.message; });
  proc.on('close', (code, signal) => {
    rs.open = false; clearTimeout(rs.endTimer);
    running.delete(agent.id); touch();
    const cur = getTask(task.id);
    if (cur.status === 'running' && runModel === 'fable' && /hit your fable limit/i.test(finalText + stderr)) {
      fableUntil = parseReset(finalText + stderr); kvSet('fableUntil', fableUntil);
      const when = new Date(fableUntil).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      emit(agent.id, 'system', { text: `Fable allowance used up. Using ${settings.fableFallback} until ${when}, then back to Fable.` });
      q(`UPDATE tasks SET status='queued', updated_at=? WHERE id=?`).run(now(), task.id); retried.add(task.id); pushTask(task.id);
      broadcast('models', modelStatus());
      for (const x of listAgents()) if (x.model === 'fable') pushAgent(x.id);
      setStatus(agent.id, 'idle', ''); return pump();
    }
    if (cur.status === 'running') {
      const failed = isError || (code !== 0 && !finalText);
      const result = failed ? (finalText || stderr.trim() || `Exited with code ${code ?? signal}`) : finalText;
      if (/No conversation found|session.*not found/i.test(stderr + result)) q('UPDATE agents SET session_id=NULL WHERE id=?').run(agent.id);
      settleRun(agent, getTask(task.id), failed, result);
    }
    const a = getAgent(agent.id);
    if (a && !a.archived) {
      const more = q(`SELECT COUNT(*) n FROM tasks WHERE agent_id=? AND status='queued'`).get(agent.id).n;
      // A one-off retires only when it has nothing queued AND nothing it delegated is still pending.
      const pending = q(`SELECT COUNT(*) n FROM tasks WHERE from_id=? AND type='task' AND status IN ('queued','running','waiting')`).get(agent.id).n;
      if (a.kind === 'oneoff' && !more && !pending) retireAgent(agent.id);
      else setStatus(agent.id, cur.status === 'cancelled' ? 'idle' : (isError ? 'error' : 'idle'), '');
    }
    pump();
  });
}

// What an agent is told about its connectors (apps it can use through tools)
function connectorNote(a) {
  const all = connectors.enabledList(); if (!all.length) return '';
  const mine = a.kind === 'chief' ? all : all.filter((c) => JSON.parse(a.connectors || '[]').includes(c.id));
  if (!mine.length) return '';
  return `\nCONNECTORS (apps you can use through their tools; the user may need to approve each use):\n${mine.map((c) => `- ${c.name} [id: ${c.id}]${c.description ? `: ${c.description}` : ''}`).join('\n')}\n${a.kind === 'chief' ? 'Only give an agent a connector (create_agent "connectors": [ids]) when its job truly needs that app. Never hand out email, payments or accounts casually.\n' : ''}`;
}

// ── user attachments + follow-ups
const UPLOAD_MAX = 50 * 1048576;
const IMG_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
function validUploads(wf, list) {
  if (!Array.isArray(list)) return [];
  const root = sharedDir(wf);
  return list.slice(0, 20).map((f) => String(f?.rel || '')).filter((rel) => /^uploads\/[^/]+$/.test(rel)).flatMap((rel) => {
    try { const real = fs.realpathSync(path.join(root, rel)); if (!real.startsWith(root + path.sep)) return []; const st = fs.statSync(real); return st.isFile() ? [{ rel, name: rel.replace(/^uploads\/\d{8}-\d{6}-[0-9a-f]{4}-/, ''), size: st.size, kind: fileKind(rel) }] : []; } catch { return []; }
  });
}
// Message content for Claude Code: the text, where each attached file lives for THIS agent, and images inline so it can see them
function userContent(agent, text, files = [], gateway = false) {
  const wf = agent.workflow_id || 'main';
  const where = (f) => agent.workstation === 'isolated' ? `/shared/${f.rel}` : path.join(sharedDir(wf), f.rel);
  let t = text || '';
  if (files.length) t += `${t ? '\n\n' : ''}[The user attached ${files.length > 1 ? `${files.length} files` : 'a file'}:\n${files.map((f) => `- ${f.name}: ${where(f)}`).join('\n')}${files.some((f) => f.kind === 'image') && !gateway ? '\nImages are also included below so you can see them.' : ''}]`;
  const blocks = [{ type: 'text', text: t || '(no text)' }];
  if (!gateway) for (const f of files) {
    const ext = path.extname(f.rel).toLowerCase(); if (!IMG_TYPES[ext] || f.size > 5 * 1048576) continue;
    try { blocks.push({ type: 'image', source: { type: 'base64', media_type: IMG_TYPES[ext], data: fs.readFileSync(path.join(sharedDir(wf), f.rel)).toString('base64') } }); } catch {}
  }
  return blocks;
}
// A message to an agent that's mid-task goes straight into that run instead of waiting for it to finish
function injectMessage(a, text, files) {
  const run = running.get(a.id); if (!run?.open || !run.send) return false;
  if (!run.send(`[Follow-up from the user while you work. Take it into account in what you're doing now]\n${text}`, files)) return false;
  run.lastInject = now(); if (run.endTimer) { clearTimeout(run.endTimer); run.endTimer = null; }
  emit(a.id, 'user_msg', { text, live: true, task: run.taskId, ...(files.length ? { files, wf: a.workflow_id || 'main' } : {}) });
  setStatus(a.id, 'working', 'Reading your follow-up');
  return true;
}

// ── deliverable files: shown as cards in chat, up the chain of whoever asked for the work
const FILE_KINDS = { image: /\.(png|jpe?g|gif|webp|svg|avif)$/i, table: /\.(csv|tsv)$/i, markdown: /\.(md|markdown)$/i, html: /\.html?$/i, pdf: /\.pdf$/i,
  text: /\.(txt|log|json|ya?ml|xml|js|mjs|ts|py|sh|css|sql|toml|ini|rs|go|java|c|cpp|h|rb|php)$/i };
const fileKind = (name) => Object.entries(FILE_KINDS).find(([, re]) => re.test(name))?.[0] || 'file';
function attachFiles(agent, task, files) {
  const wf = agent.workflow_id || 'main'; const root = sharedDir(wf);
  const list = files.map((f) => { const abs = path.join(root, f.rel); let size = 0; try { size = fs.statSync(abs).size; } catch {} return { name: f.name || path.basename(f.rel), rel: f.rel, size, kind: fileKind(f.rel), title: f.title || '' }; })
    .filter((f) => f.size > 0 || fs.existsSync(path.join(root, f.rel)));
  if (!list.length) return [];
  if (task) task = anchorOf(getTask(task.id));
  if (task) { const prev = JSON.parse(getTask(task.id)?.files || '[]'); q('UPDATE tasks SET files=? WHERE id=?').run(JSON.stringify([...prev, ...list]), task.id); }
  // each chat shows a given file once, even if it's re-shared further up the chain
  const announced = (id) => new Set(q("SELECT data FROM events WHERE agent_id=? AND kind='files'").all(id).flatMap((e) => JSON.parse(e.data).files.map((f) => f.rel)));
  const emitNew = (id) => { const have = announced(id); const fresh = list.filter((f) => !have.has(f.rel)); if (fresh.length) emit(id, 'files', { ...payload, files: fresh }); };
  const payload = { wf, files: list, from: agent.id, task: task?.id };
  emitNew(agent.id);
  // walk up: whoever delegated this task, and whoever delegated theirs, … up to the agent the user talked to
  const seen = new Set([agent.id]); let t = task;
  for (let hops = 0; t && hops < 12; hops++) {
    const boss = getAgent(t.from_id);
    if (!boss || seen.has(boss.id)) break;
    seen.add(boss.id); emitNew(boss.id);
    t = t.parent_task ? getTask(t.parent_task) : null;
  }
  return list;
}
const safeName = (n) => path.basename(String(n || 'file')).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
// Resolve a path an agent wants to share into a file inside its workflow's shared folder (copying it there if needed).
async function collectFile(agent, p, taskId) {
  const wf = agent.workflow_id || 'main'; const root = sharedDir(wf);
  const destDir = path.join(root, 'outputs', `task-${taskId || 'misc'}`);
  if (agent.workstation === 'isolated') {
    const inShared = p.startsWith('/shared/') ? path.join(root, p.slice('/shared/'.length)) : null;
    if (inShared && path.resolve(inShared).startsWith(root + path.sep) && fs.existsSync(inShared)) return { rel: path.relative(root, inShared), name: path.basename(inShared) };
    if (!wsInfo.has(agent.id)) throw new Error('Your computer is asleep; save the file to /shared and share that path.');
    fs.mkdirSync(destDir, { recursive: true }); const dest = path.join(destDir, safeName(p));
    const r = await run('docker', ['cp', `${cname(agent.id)}:${p}`, dest]);
    if (r.code) throw new Error(`Couldn't copy ${p} from your computer: ${r.stderr.trim().slice(0, 200)}`);
    if (fs.statSync(dest).isDirectory()) { fs.rmSync(dest, { recursive: true, force: true }); throw new Error('That is a folder. Share files one at a time (or zip the folder first).'); }
    return { rel: path.relative(root, dest), name: path.basename(dest) };
  }
  // host agents: their workspace or the shared folder
  const ws = path.join(WORKSPACES, agent.id);
  const abs = path.resolve(path.isAbsolute(p) ? p : path.join(ws, p));
  const real = fs.realpathSync(abs);
  if (!(real.startsWith(root + path.sep) || real.startsWith(ws + path.sep))) throw new Error(`Only files in your workspace (${ws}) or the shared folder (${root}) can be shared.`);
  if (!fs.statSync(real).isFile()) throw new Error('That is not a file.');
  if (fs.statSync(real).size > 50e6) throw new Error('That file is over 50 MB.');
  if (real.startsWith(root + path.sep)) return { rel: path.relative(root, real), name: path.basename(real) };
  fs.mkdirSync(destDir, { recursive: true }); const dest = path.join(destDir, safeName(real)); fs.copyFileSync(real, dest);
  return { rel: path.relative(root, dest), name: path.basename(dest) };
}

// "📎 Files" note for a result, with the path the receiving agent can actually open
function filesNote(task, reader) {
  const files = JSON.parse(getTask(task.id)?.files || '[]'); if (!files.length) return '';
  const base = reader?.workstation === 'isolated' ? '/shared' : sharedDir(reader?.workflow_id || 'main');
  return `\n\n📎 Files (already shown to the user in chat; don't re-share them): ${files.map((f) => `${f.name} → ${base}/${f.rel}`).join(', ')}`;
}
function routeResult(agent, task, failed) {
  if (task.type !== 'task') return;
  const boss = getAgent(task.from_id);
  if (!boss || boss.archived) return; // user / scheduler: result stays in the agent's feed
  try {
    enqueue({ agent_id: boss.id, from_id: agent.id, type: 'report', parent_task: task.id, depth: task.depth,
      title: `Result: ${task.title}`,
      body: `[Result from ${agent.name} (${agent.id}) for task #${task.id} "${task.title}"${failed ? ' — FAILED' : ''}]\n${task.result}${filesNote(task, boss)}` });
  } catch (e) { emit(agent.id, 'tool_error', { text: `Could not report back: ${e.message}` }); }
}

function stopAgent(id) {
  if (getAgent(id)?.kind === 'cloud') cloud?.cancelForAgent(id);
  const r = running.get(id);
  q(`UPDATE tasks SET status='cancelled', updated_at=? WHERE agent_id=? AND status='running'`).run(now(), id);
  if (r?.proc) { r.proc.kill('SIGTERM'); setTimeout(() => r.proc.exitCode === null && r.proc.kill('SIGKILL'), 4000); }
  if (r) pushTask(r.taskId);
  for (const ap of q(`SELECT id FROM approvals WHERE agent_id=? AND status='pending'`).all(id)) decideApproval(ap.id, 'expired');
}

// ───────────────────────── approvals ─────────────────────────
function createApproval(agentId, { kind, tool, input }) {
  const a = getAgent(agentId);
  const allowed = JSON.parse(a?.allowed_tools || '[]');
  if (kind === 'permission' && allowed.includes(tool)) return { id: null, status: 'allowed' };
  const id = crypto.randomUUID();
  q(`INSERT INTO approvals(id,agent_id,kind,tool,input,status,ts) VALUES(?,?,?,?,?,'pending',?)`).run(id, agentId, kind, tool, JSON.stringify(input || {}), now());
  setStatus(agentId, 'waiting', kind === 'question' ? 'Waiting for your answer' : `Needs approval: ${tool}`);
  broadcast('approval', publicApproval(q('SELECT * FROM approvals WHERE id=?').get(id)));
  return { id, status: 'pending' };
}
const publicApproval = (r) => ({ ...r, input: JSON.parse(r.input || '{}') });
const secretAnswers = new Map(); // approval id -> secret answer, until the agent picks it up
function decideApproval(id, status, answer = null) {
  const r = q('SELECT * FROM approvals WHERE id=?').get(id);
  if (!r || r.status !== 'pending') return r;
  if (answer && JSON.parse(r.input || '{}').secret) { secretAnswers.set(id, answer); setTimeout(() => secretAnswers.delete(id), 10 * 60e3); answer = '•••••• (secret, not saved)'; }
  q('UPDATE approvals SET status=?, answer=? WHERE id=?').run(status, answer, id);
  emit(r.agent_id, 'approval', { tool: r.tool, kind: r.kind, status, answer, input: JSON.parse(r.input) });
  if (running.has(r.agent_id) || getAgent(r.agent_id)?.kind === 'cloud') setStatus(r.agent_id, 'working', status === 'allowed' ? `Approved: ${r.tool}` : 'Continuing');
  broadcast('approval', publicApproval(q('SELECT * FROM approvals WHERE id=?').get(id)));
  return r;
}

// ───────────────────────── system check (first-run setup) ─────────────────────────
// What a new install needs: Claude Code (required, signed in), Docker + the agent-computer image (optional), Tailscale (optional).
let sysCache = { at: 0, v: null };
const imageBuild = { running: false, tail: [], error: null };
async function systemStatus(fresh) {
  if (!fresh && sysCache.v && now() - sysCache.at < 30000) return { ...sysCache.v, image: { ...sysCache.v.image, building: imageBuild.running, log: imageBuild.tail.slice(-6), error: imageBuild.error } };
  const [ver, auth, dock, ts] = await Promise.all([
    run(CLAUDE, ['--version'], { timeout: 15000 }), run(CLAUDE, ['auth', 'status', '--json'], { timeout: 15000 }),
    run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15000 }), run(findTailscale(), ['version'], { timeout: 8000, env: tsEnv() }),
  ]);
  let a = null; try { a = JSON.parse(auth.stdout); } catch {}
  const img = dock.code === 0 ? await run('docker', ['image', 'inspect', WS_IMAGE, '--format', '{{.Size}}'], { timeout: 15000 }) : { code: 1 };
  const v = {
    version: APP_VERSION, platform: process.platform, arch: process.arch, desktop: !!process.versions.electron,
    claude: { installed: ver.code === 0, version: ver.stdout.trim().split(' ')[0] || null, loggedIn: !!a?.loggedIn, method: a?.authMethod || null },
    docker: { running: dock.code === 0, version: dock.stdout.trim() || null, installed: dock.code === 0 || !/ENOENT|not found/i.test(dock.stderr) },
    image: { name: WS_IMAGE, present: img.code === 0 },
    tailscale: { installed: ts.code === 0 && /^\d+\.\d+/.test(ts.stdout.trim()) },
    macMajor: macMajor(),
    dockerCredsIssue: dockerCredsIssue(),
  };
  sysCache = { at: now(), v };
  return { ...v, image: { ...v.image, building: imageBuild.running, log: imageBuild.tail.slice(-6), error: imageBuild.error } };
}
// A leftover Docker Desktop config ("credsStore": "desktop") breaks `docker pull` once Desktop is gone (e.g. switched to Colima)
function dockerCredsIssue() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.docker', 'config.json'), 'utf8'));
    if (c.credsStore !== 'desktop') return false;
    return !(process.platform === 'darwin' ? fs.existsSync('/Applications/Docker.app') : fs.existsSync('/usr/bin/docker-credential-desktop'));
  } catch { return false; }
}
function buildImage() {
  if (imageBuild.running) return;
  Object.assign(imageBuild, { running: true, tail: [], error: null });
  const p = spawn('docker', ['build', '-t', WS_IMAGE, path.join(ROOT, 'workstation')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const take = (d) => { for (const l of String(d).split('\n').filter(Boolean)) imageBuild.tail.push(l.slice(0, 200)); imageBuild.tail = imageBuild.tail.slice(-40); broadcast('system-build', { building: true, log: imageBuild.tail.slice(-6) }); };
  p.stdout.on('data', take); p.stderr.on('data', take);
  p.on('error', (e) => { imageBuild.error = e.message; });
  p.on('close', (code) => {
    imageBuild.running = false; if (code) imageBuild.error = imageBuild.error || `docker build exited with code ${code}`;
    sysCache.at = 0; broadcast('system-build', { building: false, ok: !code, error: imageBuild.error });
  });
}

// ───────────────────────── HTTP ─────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 1e6) throw new Error('Body too large'); }
  return s ? JSON.parse(s) : {};
}

// Who may talk to Codaly: direct localhost, or the owner's own Tailscale login via `tailscale serve`.
function authorized(req) {
  const viaProxy = 'x-forwarded-for' in req.headers || 'tailscale-user-login' in req.headers;
  if (!viaProxy) return ['127.0.0.1', 'localhost'].includes((req.headers.host || '').replace(/:\d+$/, ''));
  return !!OWNER && req.headers['tailscale-user-login'] === OWNER;
}

function snapshot() {
  return {
    agents: listAgents(true).filter((a) => !a.archived || now() - a.created_at < 864e5 * 7).map(publicAgent),
    tasks: q('SELECT * FROM tasks ORDER BY id DESC LIMIT 300').all(),
    approvals: q(`SELECT * FROM approvals WHERE status='pending' ORDER BY ts`).all().map(publicApproval),
    schedules: listSchedules(),
    workflows: listWorkflows(), bridges: listBridges(), templates: listTemplates(), cloud: cloud?.publicState(), providers: providers.publicState(), catalog: providers.catalog(), connectors: connectors.publicState(),
    settings, rateLimit, capacity: capacity(), models: modelStatus(), limits: { idleMinutes: settings.idleMinutes, shared: SHARED, owner: OWNER, remoteUrl: REMOTE_URL, dataDir: DATA },
  };
}

function proxyHttp(req, res, port, p) {
  const up = http.request({ host: '127.0.0.1', port, path: p, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${port}` } }, (pr) => {
    res.writeHead(pr.statusCode, pr.headers); pr.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'Computer is not reachable (asleep?)' }); });
  req.pipe(up);
}

const routes = [
  ['GET', /^\/api\/state$/, (req, res) => json(res, 200, snapshot())],
  ['GET', /^\/api\/stream$/, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(`event: hello\ndata: {}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  }],
  ['GET', /^\/api\/agents\/([\w-]+)\/events$/, (req, res, [id], url) => {
    const before = Number(url.searchParams.get('before')) || 1e15;
    const rows = q('SELECT * FROM events WHERE agent_id=? AND id<? ORDER BY id DESC LIMIT 200').all(id, before);
    json(res, 200, rows.reverse().map((r) => ({ ...r, data: JSON.parse(r.data) })));
  }],
  ['GET', /^\/api\/files$/, (req, res, _, url) => {
    // serve a file from a workflow's shared folder; agent-made content is untrusted, so html/svg are sandboxed
    const wf = url.searchParams.get('wf') || 'main'; if (!getWf(wf)) return json(res, 404, { error: 'no such workflow' });
    const root = sharedDir(wf); let real;
    try { real = fs.realpathSync(path.resolve(root, url.searchParams.get('p') || '')); } catch { return json(res, 404, { error: 'not found' }); }
    if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) return json(res, 404, { error: 'not found' });
    const ext = path.extname(real).toLowerCase();
    const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
      '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8', '.json': 'application/json; charset=utf-8' };
    const type = types[ext] || (fileKind(real) === 'text' || fileKind(real) === 'markdown' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    const headers = { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache', 'content-length': fs.statSync(real).size };
    if (/html|svg/.test(type)) headers['content-security-policy'] = "sandbox allow-scripts; default-src 'self' data: blob: https: 'unsafe-inline'";
    if (url.searchParams.get('dl') || type === 'application/octet-stream') headers['content-disposition'] = `attachment; filename="${path.basename(real).replace(/"/g, '')}"`;
    res.writeHead(200, headers); fs.createReadStream(real).pipe(res);
  }],
  ['GET', /^\/api\/agents\/([\w-]+)\/screen\.jpg$/, async (req, res, [id], url) => {
    if (!wsInfo.has(id)) return json(res, 404, { error: 'asleep' });
    const buf = await screenshot(id, Math.min(1440, Number(url.searchParams.get('w')) || 560));
    if (!buf) return json(res, 503, { error: 'no screen' });
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); res.end(buf);
  }],
  ['GET', /^\/ws\/([\w-]+)\/vnc(\/.*)?$/, (req, res, [id, rest], url) => {
    const w = wsInfo.get(id); if (!w) return json(res, 404, { error: 'Computer is asleep' });
    proxyHttp(req, res, w.vnc, (rest || '/') + url.search);
  }],
  ['POST', /^\/api\/agents$/, async (req, res) => {
    const b = await body(req);
    const wf = b.workflow_id && getWf(b.workflow_id) ? b.workflow_id : (b.parent_id ? wfOf(b.parent_id) : 'main');
    const a = createAgent({ ...b, created_by: 'user', workflow_id: wf, parent_id: b.parent_id || chiefOf(wf) });
    if (EFFORTS.includes(b.effort) && b.effort) { q('UPDATE agents SET effort=? WHERE id=?').run(b.effort, a.id); pushAgent(a.id); }
    if (b.task) enqueue({ agent_id: a.id, from_id: 'user', body: b.task });
    json(res, 200, { agent: publicAgent(a) });
  }],
  ['PATCH', /^\/api\/agents\/([\w-]+)$/, async (req, res, [id]) => {
    const b = await body(req); const a = getAgent(id); if (!a) return json(res, 404, { error: 'not found' });
    const f = { name: b.name ?? a.name, icon: b.icon ?? a.icon, role: b.role ?? a.role, instructions: b.instructions ?? a.instructions,
      model: validModel(b.model) ? b.model : a.model,
      effort: EFFORTS.includes(b.effort) ? b.effort : a.effort,
      autonomy: ['ask', 'trusted'].includes(b.autonomy) ? b.autonomy : a.autonomy,
      workstation: ['isolated', 'host'].includes(b.workstation) ? b.workstation : a.workstation,
      ws_mode: ['light', 'desktop'].includes(b.ws_mode) ? b.ws_mode : a.ws_mode,
      parent_id: a.kind === 'chief' ? null : (b.parent_id && getAgent(b.parent_id) && b.parent_id !== id && wfOf(b.parent_id) === a.workflow_id ? b.parent_id : a.parent_id),
      allowed_tools: Array.isArray(b.allowed_tools) ? JSON.stringify(b.allowed_tools) : a.allowed_tools };
    if (Array.isArray(b.connectors) && a.kind !== 'chief') q('UPDATE agents SET connectors=? WHERE id=?').run(JSON.stringify([...new Set(b.connectors.map(String))]), id);
    q('UPDATE agents SET name=?,icon=?,role=?,instructions=?,model=?,effort=?,autonomy=?,workstation=?,parent_id=?,allowed_tools=? WHERE id=?')
      .run(f.name, f.icon, f.role, f.instructions, f.model, f.effort ?? '', f.autonomy, f.workstation, f.parent_id, f.allowed_tools, id);
    if (a.workstation === 'isolated' && f.workstation === 'host' && wsInfo.has(id)) sleepWorkstation(id);
    if (f.ws_mode !== a.ws_mode) await setComputerMode(id, f.ws_mode);
    pushAgent(id); json(res, 200, { ok: true });
  }],
  ['POST', /^\/api\/agents\/([\w-]+)\/message$/, async (req, res, [id]) => {
    const b = await body(req); const text = String(b.text || '').trim();
    const a = getAgent(id); if (!a) return json(res, 404, { error: 'no such agent' });
    const files = validUploads(a.workflow_id || 'main', b.files);
    if (!text && !files.length) return json(res, 400, { error: 'empty' });
    if (injectMessage(a, text, files)) return json(res, 200, { injected: true });
    json(res, 200, { task: enqueue({ agent_id: id, from_id: 'user', body: text, attachments: files }) });
  }],
  ['POST', /^\/api\/uploads$/, async (req, res, _, url) => {
    // raw file body; saved to the workflow's shared folder so every agent (host or isolated) can reach it
    const wf = url.searchParams.get('wf') || 'main'; if (!getWf(wf)) return json(res, 404, { error: 'no such workflow' });
    const name = (String(url.searchParams.get('name') || 'file').split(/[\\/]/).pop().replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '') || 'file').slice(-120);
    const dir = path.join(sharedDir(wf), 'uploads'); fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const rel = `uploads/${stamp}-${crypto.randomBytes(2).toString('hex')}-${name}`; const abs = path.join(sharedDir(wf), rel);
    let size = 0; const out = fs.createWriteStream(abs);
    try {
      for await (const c of req) { size += c.length; if (size > UPLOAD_MAX) throw new Error(`File too large (max ${UPLOAD_MAX / 1048576} MB)`); out.write(c); }
      await new Promise((r) => out.end(r));
    } catch (e) { out.destroy(); fs.rmSync(abs, { force: true }); return json(res, 413, { error: e.message }); }
    json(res, 200, { rel, name, size, kind: fileKind(name) });
  }],
  ['POST', /^\/api\/agents\/([\w-]+)\/stop$/, (req, res, [id]) => { stopAgent(id); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/agents\/([\w-]+)\/reset$/, (req, res, [id]) => {
    stopAgent(id); q('UPDATE agents SET session_id=NULL WHERE id=?').run(id); emit(id, 'system', { text: 'Memory cleared. Next task starts a fresh conversation.' }); pushAgent(id); json(res, 200, { ok: true });
  }],
  ['POST', /^\/api\/agents\/([\w-]+)\/computer$/, async (req, res, [id]) => {
    const b = await body(req); const a = getAgent(id);
    if (!a || a.workstation !== 'isolated') return json(res, 400, { error: 'This agent works on your machine, not an isolated computer.' });
    if (b.action === 'mode') {
      await setComputerMode(id, b.mode);
      if (b.wake) acquireWorkstation(id).catch((e) => emit(id, 'tool_error', { text: e.message }));
    } else if (b.action === 'wake') {
      if (!wsInfo.has(id) && !canBootComputer(modeOf(id)) && !freeAWorkstation()) return json(res, 409, { error: 'Not enough free memory to boot another computer right now.' });
      ensureWorkstation(id).catch((e) => emit(id, 'tool_error', { text: e.message }));
    } else if (b.action === 'sleep') {
      if (running.has(id)) return json(res, 409, { error: 'Agent is working. Stop it first.' });
      await sleepWorkstation(id);
    } else if (b.action === 'wipe') {
      if (running.has(id)) return json(res, 409, { error: 'Agent is working. Stop it first.' });
      await destroyWorkstation(id); emit(id, 'system', { text: 'Computer wiped. A fresh one is created on the next task.' });
    }
    json(res, 200, { ok: true });
  }],
  ['DELETE', /^\/api\/agents\/([\w-]+)$/, (req, res, [id]) => { retireAgent(id); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/tasks\/(\d+)\/cancel$/, (req, res, [id]) => {
    const t = getTask(Number(id)); if (!t) return json(res, 404, { error: 'not found' });
    if (t.status === 'running') stopAgent(t.agent_id);
    else if (t.status === 'queued' || t.status === 'waiting') { q(`UPDATE tasks SET status='cancelled', updated_at=? WHERE id=?`).run(now(), t.id); pushTask(t.id); }
    json(res, 200, { ok: true });
  }],
  ['POST', /^\/api\/schedules$/, async (req, res) => json(res, 200, { schedule: createSchedule({ ...(await body(req)), created_by: 'user' }) })],
  ['DELETE', /^\/api\/schedules\/(\d+)$/, (req, res, [id]) => { q('UPDATE schedules SET enabled=0 WHERE id=?').run(Number(id)); broadcast('schedules', listSchedules()); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/approvals\/([\w-]+)$/, async (req, res, [id]) => {
    const b = await body(req); const r = q('SELECT * FROM approvals WHERE id=?').get(id);
    if (!r) return json(res, 404, { error: 'not found' });
    if (b.decision === 'always') {
      const a = getAgent(r.agent_id); const list = JSON.parse(a.allowed_tools || '[]');
      if (!list.includes(r.tool)) list.push(r.tool);
      q('UPDATE agents SET allowed_tools=? WHERE id=?').run(JSON.stringify(list), a.id); pushAgent(a.id);
    }
    const status = r.kind === 'question' ? (b.decision === 'deny' ? 'dismissed' : 'answered') : (b.decision === 'deny' ? 'denied' : 'allowed');
    decideApproval(id, status, b.answer || null);
    json(res, 200, { ok: true });
  }],
  ['POST', /^\/api\/diag$/, async (req, res) => {
    const b = await body(req); const line = JSON.stringify({ at: new Date().toISOString(), ua: String(b.ua || '').slice(0, 160), w: b.w, items: (b.items || []).slice(0, 200) });
    const f = path.join(DATA, 'diag.log'); fs.appendFileSync(f, line + '\n');
    try { if (fs.statSync(f).size > 2e6) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(-1e6)); } catch {}
    json(res, 200, { ok: true });
  }],
  ['GET', /^\/api\/system$/, async (req, res, _, url) => json(res, 200, await systemStatus(url.searchParams.get('fresh') === '1'))],
  ['POST', /^\/api\/system\/build-image$/, async (req, res) => { buildImage(); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/providers$/, async (req, res) => {
    const st = providers.update(await body(req));
    broadcast('providers', { providers: st, catalog: providers.catalog() }); json(res, 200, st);
  }],
  ['GET', /^\/api\/providers\/(openrouter|local)\/models$/, async (req, res, [p]) => json(res, 200, { models: await providers.listModels(p) })],
  ['GET', /^\/api\/connectors$/, async (req, res, _, url) => { if (url.searchParams.get('scan')) await connectors.scanAccount(true); json(res, 200, connectors.publicState()); }],
  ['GET', /^\/api\/connectors\/search$/, async (req, res, _, url) => {
    try { json(res, 200, await connectors.search(String(url.searchParams.get('q') || '').slice(0, 80), url.searchParams.get('cursor'))); }
    catch (e) { json(res, 502, { error: e.message }); }
  }],
  ['POST', /^\/api\/connectors$/, async (req, res) => {
    const b = await body(req);
    try {
      let entry;
      if (b.custom) {
        const c = b.custom; const isUrl = /^https?:\/\//.test(String(c.target || '').trim());
        if (!c.name || !c.target) throw new Error('Give it a name and a command or URL.');
        const parts = String(c.target).trim().match(/"[^"]*"|\S+/g).map((x) => x.replace(/^"|"$/g, ''));
        const kv = String(c.env || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf('='); return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : null; }).filter(Boolean);
        entry = isUrl ? { title: c.name, kind: 'custom-http', transport: 'http', url: parts[0], headers: [], fields: kv.map(([k]) => ({ key: `header:${k}`, label: k, secret: true, required: true })) }
          : { title: c.name, kind: 'custom', command: parts[0], cmdArgs: parts.slice(1), fields: kv.map(([k]) => ({ key: `env:${k}`, label: k, secret: true, required: true })) };
        b.values = Object.fromEntries(kv.map(([k, v]) => [isUrl ? `header:${k}` : `env:${k}`, v]));
      } else entry = connectors.normalize(b.server);
      if (!entry) throw new Error('Codaly can\'t run this connector (no supported package or URL).');
      const it = connectors.install(entry, b.values || {}, { custom: !!b.custom });
      pushConnectors(); json(res, 200, { ok: true, id: it.id, test: await connectors.test(it.id) });
    } catch (e) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/connectors\/([^/]+)$/, async (req, res, [id]) => {
    try { connectors.update(decodeURIComponent(id), await body(req)); pushConnectors(); json(res, 200, connectors.publicState()); } catch (e) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/connectors\/([^/]+)\/test$/, async (req, res, [id]) => {
    try { json(res, 200, await connectors.test(decodeURIComponent(id))); } catch (e) { json(res, 400, { error: e.message }); }
  }],
  ['DELETE', /^\/api\/connectors\/([^/]+)$/, (req, res, [id]) => { connectors.remove(decodeURIComponent(id)); pushConnectors(); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/providers\/test$/, async (req, res) => json(res, 200, await providers.test(CLAUDE, (await body(req)).model))],
  ['POST', /^\/api\/workflows$/, async (req, res) => { const b = await body(req); json(res, 200, { workflow: createWorkflow(b) }); }],
  ['PATCH', /^\/api\/workflows\/([\w-]+)$/, async (req, res, [id]) => {
    const b = await body(req); const w = getWf(id); if (!w) return json(res, 404, { error: 'not found' });
    q('UPDATE workflows SET name=?, icon=? WHERE id=?').run(String(b.name ?? w.name).slice(0, 40), String(b.icon ?? w.icon).slice(0, 4), id);
    pushWorkflows(); json(res, 200, { ok: true });
  }],
  ['DELETE', /^\/api\/workflows\/([\w-]+)$/, (req, res, [id]) => { deleteWorkflow(id); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/workflows\/([\w-]+)\/template$/, async (req, res, [id]) => json(res, 200, { template: saveTemplate(id, await body(req)) })],
  ['DELETE', /^\/api\/templates\/([\w-]+)$/, (req, res, [id]) => { q('DELETE FROM templates WHERE id=?').run(id); pushTemplates(); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/bridges$/, async (req, res) => {
    const b = await body(req);
    if (!getWf(b.a) || !getWf(b.b) || b.a === b.b) return json(res, 400, { error: 'Pick two different workflows.' });
    q('DELETE FROM bridges WHERE (a=? AND b=?) OR (a=? AND b=?)').run(b.a, b.b, b.b, b.a);
    q('INSERT INTO bridges(a,b,mode,created_at) VALUES(?,?,?,?)').run(b.a, b.b, b.mode === 'one-way' ? 'one-way' : 'two-way', now());
    pushWorkflows(); json(res, 200, { ok: true });
  }],
  ['DELETE', /^\/api\/bridges\/(\d+)$/, (req, res, [id]) => { q('DELETE FROM bridges WHERE id=?').run(Number(id)); pushWorkflows(); json(res, 200, { ok: true }); }],
  ['POST', /^\/api\/settings$/, async (req, res) => {
    const b = await body(req);
    if (b.paused !== undefined) settings.paused = !!b.paused;
    for (const [k, [lo, hi]] of Object.entries(SETTING_RANGES)) {
      if (b[k] !== undefined && Number.isFinite(Number(b[k]))) settings[k] = Math.round(Math.max(lo, Math.min(hi, Number(b[k]))));
    }
    if (validModel(b.defaultModel)) settings.defaultModel = b.defaultModel;
    if (['opus', 'sonnet', 'haiku'].includes(b.fableFallback)) settings.fableFallback = b.fableFallback;
    if (b.effortByModel && typeof b.effortByModel === 'object') for (const m of MODELS) if (EFFORTS.includes(b.effortByModel[m])) settings.effortByModel = { ...settings.effortByModel, [m]: b.effortByModel[m] };
    if (['isolated', 'host'].includes(b.defaultComputer)) settings.defaultComputer = b.defaultComputer;
    if (['light', 'desktop'].includes(b.defaultComputerMode)) settings.defaultComputerMode = b.defaultComputerMode;
    if (b.reset === true) settings = { ...DEFAULT_SETTINGS, paused: settings.paused };
    kvSet('settings', settings); broadcast('settings', settings); broadcast('models', modelStatus()); for (const x of listAgents()) if (x.model === 'fable') pushAgent(x.id); pump();
    json(res, 200, settings);
  }],

  // ── internal API, used only by mcp-team.js inside agents
  ['GET', /^\/internal\/agents$/, (req, res, _, __, caller) => json(res, 200, { agents: listAgents(false, caller.workflow_id) })],
  ['POST', /^\/internal\/share_file$/, async (req, res, _, __, caller) => {
    const b = await body(req); const taskId = running.get(caller.id)?.taskId || null;
    const f = await collectFile(caller, String(b.path || ''), taskId);
    const [shared] = attachFiles(caller, taskId ? getTask(taskId) : null, [{ ...f, title: b.title }]);
    json(res, 200, { ok: true, file: shared, note: `Shared ${shared.name}. It appears as a card in the chat of whoever asked for this work.` });
  }],
  ['GET', /^\/internal\/workflows$/, (req, res, _, __, caller) => json(res, 200, { workflows: linkedWorkflows(caller.workflow_id) })],
  ['POST', /^\/internal\/message_workflow$/, async (req, res, _, __, caller) => {
    const b = await body(req);
    if (caller.kind !== 'chief') return json(res, 403, { error: 'Only your workflow\'s Chief can message other workflows. Ask your Chief.' });
    if (!getWf(b.workflow_id) || !canSend(caller.workflow_id, b.workflow_id)) return json(res, 403, { error: 'There is no bridge from your workflow to that one. The user can add one in the dashboard.' });
    const cur = running.get(caller.id); const parent = cur ? anchorOf(getTask(cur.taskId)) : null;
    const target = chiefOf(b.workflow_id);
    const task = enqueue({ agent_id: target, from_id: caller.id, title: b.title, body: `[Via bridge from the "${getWf(caller.workflow_id).name}" workflow]\n${b.task}`, parent_task: parent?.id, depth: (parent?.depth || 0) + 1 });
    emit(caller.id, 'delegate', { to: target, task: task.id, title: task.title, text: b.task, bridge: b.workflow_id });
    json(res, 200, { task });
  }],
  ['POST', /^\/internal\/agents$/, async (req, res, _, __, caller) => {
    const b = await body(req);
    if (b.model && !validModel(b.model)) return json(res, 400, { error: `Model "${b.model}" isn't available. Use one of: ${providers.catalog().map((m) => m.id).join(', ')}` });
    const mine = caller.kind === 'chief' ? connectors.enabledList().map((c) => c.id) : JSON.parse(caller.connectors || '[]');
    const bad = (Array.isArray(b.connectors) ? b.connectors : []).filter((g) => !mine.includes(g));
    if (bad.length) return json(res, 400, { error: `You can't give connector(s) ${bad.join(', ')}. Available to you: ${mine.join(', ') || 'none'}.` });
    const a = createAgent({ name: b.name, role: b.role, instructions: b.instructions, icon: b.icon, model: b.model, workstation: b.workstation, computer: b.computer, workflow_id: caller.workflow_id,
      kind: b.kind === 'oneoff' ? 'oneoff' : 'standing', autonomy: caller.autonomy, parent_id: caller.id, created_by: caller.id, connectors: b.connectors });
    json(res, 200, { agent: a });
  }],
  ['POST', /^\/internal\/delegate$/, async (req, res, _, __, caller) => {
    const b = await body(req);
    if (b.agent_id === caller.id) return json(res, 400, { error: 'You cannot delegate to yourself.' });
    if (wfOf(b.agent_id) !== caller.workflow_id) return json(res, 403, { error: 'That agent is not on your team. Other workflows are reachable only through bridges (message_workflow).' });
    const cur = running.get(caller.id); const parent = cur ? anchorOf(getTask(cur.taskId)) : null;
    const task = enqueue({ agent_id: b.agent_id, from_id: caller.id, title: b.title, body: b.task, parent_task: parent?.id, depth: (parent?.depth || 0) + 1 });
    emit(caller.id, 'delegate', { to: b.agent_id, task: task.id, title: task.title, text: b.task });
    json(res, 200, { task });
  }],
  ['POST', /^\/internal\/retire$/, async (req, res, _, __, caller) => {
    const b = await body(req); const t = getAgent(b.agent_id);
    if (!t) return json(res, 404, { error: 'No such agent' });
    if (t.workflow_id !== caller.workflow_id) return json(res, 403, { error: 'That agent is not on your team.' });
    if (caller.kind !== 'chief' && t.parent_id !== caller.id) return json(res, 403, { error: 'You can only retire agents you manage.' });
    retireAgent(t.id); json(res, 200, { ok: true });
  }],
  ['POST', /^\/internal\/computer$/, async (req, res, _, __, caller) => {
    if (caller.workstation !== 'isolated') return json(res, 400, { error: 'You work on the host machine; you have no isolated computer.' });
    const b = await body(req);
    const switched = b.mode ? await setComputerMode(caller.id, b.mode) : false;
    await acquireWorkstation(caller.id); json(res, 200, { ok: true, mode: modeOf(caller.id), switched });
  }],
  ['GET', /^\/internal\/schedules$/, (req, res, _, __, caller) => json(res, 200, { schedules: listSchedules().filter((s) => wfOf(s.agent_id) === caller.workflow_id) })],
  ['POST', /^\/internal\/schedules$/, async (req, res, _, __, caller) => {
    const b = await body(req);
    if (b.agent_id && wfOf(b.agent_id) !== caller.workflow_id) return json(res, 403, { error: 'That agent is not on your team.' });
    const s = createSchedule({ ...b, agent_id: b.agent_id || caller.id, created_by: caller.id });
    emit(caller.id, 'schedule', { id: s.id, agent: s.agent_id, label: s.label, task: s.task });
    json(res, 200, { schedule: s });
  }],
  ['POST', /^\/internal\/schedules\/(\d+)\/cancel$/, (req, res, [id]) => { q('UPDATE schedules SET enabled=0 WHERE id=?').run(Number(id)); broadcast('schedules', listSchedules()); json(res, 200, { ok: true }); }],
  ['POST', /^\/internal\/approvals$/, async (req, res, _, __, caller) => json(res, 200, createApproval(caller.id, await body(req)))],
  ['GET', /^\/internal\/approvals\/([\w-]+)$/, (req, res, [id]) => {
    const r = q('SELECT status, answer FROM approvals WHERE id=?').get(id);
    if (r && secretAnswers.has(id)) { r.answer = secretAnswers.get(id); secretAnswers.delete(id); }
    json(res, r ? 200 : 404, r || { error: 'not found' });
  }],
];

cloud = createCloud({ db, q, now, kvGet, kvSet, emit, broadcast, setStatus, getAgent, getTask, pushTask, pushAgent, routeResult, createApproval,
  listWorkflows, chiefOf, sharedDir, createAgent, listAgents, retireAgent, enqueue, attachFiles, REMOTE_URL });
for (const [m, re, fn] of cloud.routes) routes.push([m, re, async (req, res) => json(res, 200, await fn(req.method === 'DELETE' ? {} : await body(req)))]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    let caller = null;
    const cdp = url.pathname.match(/^\/cdp\/([0-9a-f]+)\/([\w-]+)(\/.*)?$/);
    if (cdp) {
      if (cdp[1] !== TOKEN || 'x-forwarded-for' in req.headers || getAgent(cdp[2])?.workstation !== 'isolated') return json(res, 403, { error: 'forbidden' });
      const w = await acquireWorkstation(cdp[2]);
      const r = await fetch(`http://127.0.0.1:${w.cdp}${cdp[3] || '/json/version'}`);
      const text = (await r.text()).replace(/ws:\/\/[^/"]+/g, `ws://127.0.0.1:${PORT}/cdp/${TOKEN}/${cdp[2]}`);
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' }); return res.end(text);
    }
    if (url.pathname.startsWith('/internal/')) {
      if (req.headers['x-relay-token'] !== TOKEN || 'x-forwarded-for' in req.headers) return json(res, 403, { error: 'forbidden' });
      caller = getAgent(req.headers['x-relay-agent']);
      if (!caller) return json(res, 403, { error: 'unknown agent' });
    } else {
      if (!authorized(req)) return json(res, 403, { error: 'Codaly only answers to its owner.' });
      // Block cross-site form posts: mutations must carry our custom header (forces a CORS preflight).
      if (req.method !== 'GET' && url.pathname.startsWith('/api/') && req.headers['x-relay'] !== '1') return json(res, 403, { error: 'missing x-relay header' });
    }
    for (const [m, re, fn] of routes) {
      const match = req.method === m && url.pathname.match(re);
      if (match) return await fn(req, res, match.slice(1), url, caller);
    }
    if (req.method !== 'GET') return json(res, 404, { error: 'not found' });
    const file = path.normalize(path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(path.join(ROOT, 'public'))) return json(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, buf) => {
      if (err) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: e.message });
  }
});

// Live screen (noVNC) websocket → the agent's computer.
server.on('upgrade', (req, socket, head) => {
  const c = req.url.match(/^\/cdp\/([0-9a-f]+)\/([\w-]+)(\/.*)$/);
  if (c) {
    const w = c[1] === TOKEN && !('x-forwarded-for' in req.headers) && wsInfo.get(c[2]);
    if (!w) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    return pipeUpgrade(req, socket, head, w.cdp, c[3]);
  }
  const m = req.url.match(/^\/ws\/([\w-]+)\/vnc(\/[^?]*)?(\?.*)?$/);
  const w = m && wsInfo.get(m[1]);
  if (!authorized(req) || !w) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  pipeUpgrade(req, socket, head, w.vnc, `${m[2] || '/'}${m[3] || ''}`);
});
function pipeUpgrade(req, socket, head, port, p) {
  const up = net.connect(port, '127.0.0.1', () => {
    let hdr = `GET ${p} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]; hdr += `${k}: ${k.toLowerCase() === 'host' ? `127.0.0.1:${port}` : req.rawHeaders[i + 1]}\r\n`;
    }
    up.write(hdr + '\r\n'); if (head?.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
}

server.requestTimeout = 0;
await syncWorkstations();
server.listen(PORT, HOST, () => {
  console.log(`\n  ⟡ Codaly is live → http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`    owner (Tailscale): ${OWNER || 'unknown: remote access disabled'}`);
  console.log(`    capacity: automatic (keeps ${settings.reserveMB} MB free) · computers sleep after ${settings.idleMinutes} min idle · host browser: ${HOST_CHROME ? 'yes' : 'not found'}\n`);
  pump();
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const [id] of running) stopAgent(id); setTimeout(() => process.exit(0), 300); });
