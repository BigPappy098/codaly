// Codaly dashboard: vanilla JS, no build step.
// Sections: utils · state & sync · top bar · views · flow engine · team · chat · agent panel · tasks · approvals · settings · dialogs
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
const mqMobile = matchMedia('(max-width: 760px)'), mqMid = matchMedia('(max-width: 1100px)');
const isMobile = () => mqMobile.matches;
const overlayPanel = () => mqMid.matches; // agent panel slides over instead of being a column
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const S = {
  agents: new Map(), tasks: new Map(), approvals: new Map(), events: new Map(),
  wf: store.get('relay.wf', 'main'), workflows: [], bridges: [], templates: [], selByWf: store.get('relay.selByWf', {}),
  selected: 'chief', settings: { paused: false }, rateLimit: null, capacity: null, models: null, limits: {}, schedules: [],
  manual: store.get('relay.positions', {}), showRetired: false, filter: { m: 'active', d: 'active' }, tasksMine: false,
  openTasks: new Set(), tab: 'overview', viewOnly: true, view: 'chat', heights: {}, screens: {},
};
const CHIEF_HUE = 82;
const hue = (a) => (a?.kind === 'chief' ? CHIEF_HUE : a?.hue ?? 200);
const wfOf = (a) => a?.workflow_id || 'main';
const inWf = (a) => wfOf(a) === S.wf;
const wfById = (id) => S.workflows.find((w) => w.id === id);
const chiefId = (wf = S.wf) => [...S.agents.values()].find((a) => a.kind === 'chief' && wfOf(a) === wf && !a.archived)?.id || 'chief';
const isChief = (a) => a?.kind === 'chief';
const MODELS = [['haiku', 'Haiku', 'Fastest, lightest on usage'], ['sonnet', 'Sonnet', 'Balanced: the default'], ['opus', 'Opus', 'Strong reasoning, uses more'], ['fable', 'Fable', 'Most capable. Falls back automatically when its allowance runs out']];
const EFFORTS = [['', 'Recommended'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];
// every model the user has enabled (Claude + OpenRouter + local), from the server
const catalog = () => (S.catalog?.length ? S.catalog : MODELS.map(([id, label, note]) => ({ id, label, note, provider: 'claude' })));
const PROV_NAME = { claude: 'Claude', openrouter: 'OpenRouter', local: 'Local models' };
const onlyClaude = () => catalog().every((m) => m.provider === 'claude');
const bareModel = (m) => String(m || '').replace(/^(or|local):/, '');
const modelName = (m) => catalog().find((x) => x.id === m)?.label || MODELS.find(([k]) => k === m)?.[1] || bareModel(m).split('/').pop();
function modelPicker(attrs, val) {
  const groups = {}; for (const m of catalog()) (groups[m.provider] ||= []).push(m);
  const missing = val && !catalog().some((m) => m.id === val) ? `<option value="${esc(val)}" selected>${esc(modelName(val))} (not available)</option>` : '';
  return `<select ${attrs}>${missing}${Object.entries(groups).map(([p, ms]) => `<optgroup label="${PROV_NAME[p] || p}">${ms.map((m) => `<option value="${esc(m.id)}" ${m.id === val ? 'selected' : ''}>${esc(m.label)}${m.use === 'limited' ? ' · limited' : ''}</option>`).join('')}</optgroup>`).join('')}</select>`;
}
const effortName = (v) => EFFORTS.find(([k]) => k === v)?.[1] || 'Recommended';
const EFFORT_SHORT = { low: 'low', medium: 'med', high: 'high', xhigh: 'x-high', max: 'max' };
const effortSelect = (attrs, val, firstLabel = 'Recommended') => `<select ${attrs}>${EFFORTS.map(([v, l]) => `<option value="${v}" ${v === (val || '') ? 'selected' : ''}>${v ? l : firstLabel}</option>`).join('')}</select>`;
const modelLabelBase = (a) => (a.model === 'fable' && a.effective_model && a.effective_model !== 'fable' ? `fable→${a.effective_model}` : /^(or|local):/.test(a.model) ? `${modelName(a.model)}${a.model.startsWith('local:') ? ' · local' : ''}` : a.model);
const modelLabel = (a) => `${modelLabelBase(a)}${a.effective_effort ? ` · ${EFFORT_SHORT[a.effective_effort] || a.effective_effort}` : ''}`;
const computerOf = (a) => (a.kind === 'cloud' ? 'cloud' : a.workstation === 'host' ? 'host' : a.ws_mode === 'desktop' ? 'desktop' : 'light');
const isCloud = (a) => a?.kind === 'cloud';
const COMPUTERS = [['light', '◫ Light'], ['desktop', '▣ Desktop'], ['host', '⌂ This machine']];
const computerLabel = (a) => ({ host: '⌂ this machine', desktop: '▣ desktop computer', light: '◫ light computer', cloud: '☁ Anthropic cloud' })[computerOf(a)];
const nameOf = (id) => (id === 'user' ? 'You' : id === 'scheduler' ? '⏰ Schedule' : S.agents.get(id)?.name || id);
const ago = (ts) => { const s = (Date.now() - ts) / 1000; return s < 45 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };
const liveAll = () => [...S.agents.values()].filter((a) => !a.archived);
const live = () => liveAll().filter(inWf);
const busy = (a) => a && (a.status === 'working' || a.status === 'waiting');

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
}
const patchAgent = (id, body) => api(`/api/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body });
function toast(msg, err) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast on' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = 'toast'), 2600);
}
function seg(name, opts, val) { return `<div class="seg" data-name="${name}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" class="${v === val ? 'on' : ''}">${l}</button>`).join('')}</div>`; }
// Tree order: chief first, children under their manager.
function treeOrder(list) {
  const ids = new Set(list.map((a) => a.id)); const kids = new Map(); const roots = [];
  for (const a of list) (a.parent_id && ids.has(a.parent_id) ? (kids.get(a.parent_id) || kids.set(a.parent_id, []).get(a.parent_id)) : roots).push(a);
  const out = []; const walk = (a, d) => { out.push([a, d]); for (const k of kids.get(a.id) || []) walk(k, d + 1); };
  roots.forEach((r) => walk(r, 0)); return out;
}

// markdown-lite (escaped first, so it's safe)
function md(src) {
  const blocks = [];
  let s = esc(src).replace(/```(\w*)\n?([\s\S]*?)```/g, (_, l, c) => { blocks.push(`<pre><code>${c.replace(/\n$/, '')}</code></pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|\s)(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  return s.split(/\n{2,}/).map((p) => {
    if (/^\u0000\d+\u0000$/.test(p.trim())) return p.trim();
    const lines = p.split('\n');
    if (lines.every((l) => /^\s*[-*•] /.test(l))) return `<ul>${lines.map((l) => `<li>${l.replace(/^\s*[-*•] /, '')}</li>`).join('')}</ul>`;
    if (lines.every((l) => /^\s*\d+[.)] /.test(l))) return `<ol>${lines.map((l) => `<li>${l.replace(/^\s*\d+[.)] /, '')}</li>`).join('')}</ol>`;
    const h = p.match(/^#{1,3} (.*)$/); if (h && lines.length === 1) return `<h3>${h[1]}</h3>`;
    return `<p>${p.replace(/^#{1,3} (.*)$/gm, '<b>$1</b>').replace(/\n/g, '<br>')}</p>`;
  }).join('').replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
}

// ═════════════════════════ state & live sync ═════════════════════════
async function load() {
  const st = await api('/api/state');
  S.agents = new Map(st.agents.map((a) => [a.id, a]));
  S.tasks = new Map(st.tasks.map((t) => [t.id, t]));
  S.approvals = new Map(st.approvals.map((a) => [a.id, a]));
  Object.assign(S, { settings: st.settings, rateLimit: st.rateLimit, capacity: st.capacity, models: st.models, limits: st.limits || {}, schedules: st.schedules || [],
    workflows: st.workflows || [], bridges: st.bridges || [], templates: st.templates || [], cloud: st.cloud || null, providers: st.providers || null, catalog: st.catalog || [], connectors: st.connectors || null });
  const qp0 = new URLSearchParams(location.search);
  if (qp0.get('wf')) S.wf = qp0.get('wf');
  if (!wfById(S.wf)) S.wf = 'main';
  renderWfTabs(); renderTop(); renderApprovals(); renderTasks(); renderTeam(); renderStrip();
  renderGraph(); requestAnimationFrame(() => fit(false));
  const qp = new URLSearchParams(location.search);
  const want = qp.get('agent') || store.get('relay.sel');
  if (qp.get('view')) setView(qp.get('view'));
  if (qp.get('tab')) setTab(qp.get('tab'));
  const okWant = S.agents.has(want) && !S.agents.get(want).archived && inWf(S.agents.get(want));
  await selectAgent(okWant ? want : S.selByWf[S.wf] && S.agents.get(S.selByWf[S.wf]) && !S.agents.get(S.selByWf[S.wf]).archived ? S.selByWf[S.wf] : chiefId());
  if (qp.get('panel')) openPanel();
}

// ── diagnostics: record connection drops and moments the page is blocked, and send them to the server
const DIAG = { buf: [], recent: [], last: performance.now() };
function diag(kind, data = {}) { DIAG.buf.push({ t: Date.now(), kind, ...data, vis: document.visibilityState }); if (DIAG.buf.length > 200) DIAG.buf.shift(); }
const note = (s) => { DIAG.recent.push(`${(performance.now() / 1000).toFixed(1)} ${s}`); if (DIAG.recent.length > 12) DIAG.recent.shift(); };
setInterval(() => {
  const now = performance.now(), gap = now - DIAG.last - 250; DIAG.last = now;
  if (gap > 500 && document.visibilityState === 'visible') diag('blocked', { ms: Math.round(gap), before: DIAG.recent.slice(-8) });
}, 250);
document.addEventListener('visibilitychange', () => diag(document.visibilityState === 'visible' ? 'page-shown' : 'page-hidden'));
setInterval(() => {
  if (!DIAG.buf.length) return;
  const items = DIAG.buf.splice(0);
  fetch('/api/diag', { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: JSON.stringify({ ua: navigator.userAgent, w: innerWidth, items }), keepalive: true }).catch(() => DIAG.buf.unshift(...items));
}, 10000);

function connect() {
  const es = new EventSource('/api/stream');
  es.addEventListener('hello', () => {
    diag('stream-open', connect.downAt ? { downMs: Date.now() - connect.downAt } : {});
    if (connect.down) { connect.down = false; connect.downAt = 0; S.events.clear(); note('reload after reconnect'); const t = performance.now(); load().then(() => diag('reloaded', { ms: Math.round(performance.now() - t) })); }
  });
  es.onerror = () => { if (!connect.down) { connect.downAt = Date.now(); diag('stream-dropped'); } connect.down = true; };
  for (const k of ['agent', 'task', 'event', 'flow', 'approval', 'capacity']) es.addEventListener(k, () => note(k));
  es.addEventListener('agent', (e) => {
    const a = JSON.parse(e.data); const prev = S.agents.get(a.id);
    S.agents.set(a.id, a);
    renderTop(); renderWfTabs();
    if (inWf(a) || (prev && inWf(prev))) { renderGraph(); renderStrip(); renderTeam(); }
    if (a.id === S.selected) { renderChatHead(); renderTyping(); renderPanel(); }
    if (prev && prev.activity !== a.activity) tickActivity(a.id);
  });
  es.addEventListener('task', (e) => { const t = JSON.parse(e.data); S.tasks.set(t.id, t); renderTasks(); renderTop(); if (inWf(S.agents.get(t.agent_id))) renderGraph(); });
  es.addEventListener('workflows', (e) => {
    const d = JSON.parse(e.data); S.workflows = d.workflows; S.bridges = d.bridges;
    if (!wfById(S.wf)) switchWorkflow('main'); else { renderWfTabs(); renderGraph(); autoFrame(); }
    if ($('#dlg-wf').open && $('#dlg-wf').dataset.kind === 'menu') wfMenu(S.wf);
  });
  es.addEventListener('system-build', (e) => { const d = JSON.parse(e.data); Object.assign(SYS.build, d); if (!d.building) loadSystem(true); else renderSystemSection(); });
  es.addEventListener('connectors', (e) => { S.connectors = JSON.parse(e.data); if ($('#dlg-conn').open) renderConn(); renderPanel(true); });
  es.addEventListener('providers', (e) => { const d = JSON.parse(e.data); S.providers = d.providers; S.catalog = d.catalog; renderChatHead(); if ($('#settings').classList.contains('open') && !$('#settings').contains(document.activeElement)) renderSettings(); });
  es.addEventListener('cloud', (e) => { S.cloud = JSON.parse(e.data); if ($('#settings').classList.contains('open') && !$('#settings').contains(document.activeElement)) renderSettings(); if ($('#dlg-wf').open && $('#dlg-wf').dataset.kind === 'cloud') renderWizard(); });
  es.addEventListener('templates', (e) => { S.templates = JSON.parse(e.data); if ($('#settings').classList.contains('open')) renderSettings(); });
  es.addEventListener('approval', (e) => {
    const a = JSON.parse(e.data);
    if (a.status === 'pending') { S.approvals.set(a.id, a); notify(a); } else S.approvals.delete(a.id);
    renderApprovals(); renderTop(); renderWfTabs();
  });
  es.addEventListener('event', (e) => {
    const ev = JSON.parse(e.data); const list = S.events.get(ev.agent_id);
    if (list) { list.push(ev); if (ev.agent_id === S.selected) appendEvent(ev, true); }
    if (ev.kind === 'done') burst(ev.agent_id, 'var(--mint)');
    if (ev.kind === 'failed') { burst(ev.agent_id, 'var(--rose)'); nodeFx(ev.agent_id, 'shake'); }
    if (ev.kind === 'spawn') { autoFrame(); setTimeout(() => focusNodes([ev.data.child, ev.agent_id]), 900); }
  });
  es.addEventListener('flow', (e) => {
    const f = JSON.parse(e.data); const A = S.agents.get(f.from), B = S.agents.get(f.to);
    // across a bridge: in each workflow, the comet uses the bridge node as the far end
    const from = inWf(A) ? f.from : inWf(B) ? `bridge:${wfOf(A)}` : null;
    const to = inWf(B) ? f.to : inWf(A) ? `bridge:${wfOf(B)}` : null;
    if (from && to) comet(from, to, f.type, f.task);
  });
  es.addEventListener('ratelimit', (e) => { S.rateLimit = JSON.parse(e.data); renderTop(); renderSettingsStatus(); });
  es.addEventListener('capacity', (e) => { S.capacity = JSON.parse(e.data); renderTop(); renderSettingsStatus(); });
  es.addEventListener('settings', (e) => { S.settings = JSON.parse(e.data); renderTop(); if ($('#settings').classList.contains('open') && !$('#settings').contains(document.activeElement)) renderSettings(); });
  es.addEventListener('schedules', (e) => { S.schedules = JSON.parse(e.data); renderSchedules(); });
  es.addEventListener('models', (e) => { S.models = JSON.parse(e.data); renderChatHead(); });
}
function notify(a) {
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(`${nameOf(a.agent_id)} needs you`, { body: a.kind === 'question' ? a.input.question : `Approve ${a.tool}?`, tag: a.id }); } catch {}
  }
  navigator.vibrate?.(60);
}

// ═════════════════════════ top bar ═════════════════════════
function renderTop() {
  const L = liveAll(); const working = L.filter(busy).length;
  const queued = [...S.tasks.values()].filter((t) => t.status === 'queued').length;
  const set = (sel, v, zeroOk) => { const el = $(sel); el.textContent = v; el.toggleAttribute('data-zero', !v && !zeroOk); };
  set('#st-agents', L.length, true); set('#st-working', working); set('#st-queued', queued); set('#st-approvals', S.approvals.size);
  const mw = $('#m-working'), mn = $('#m-needs');
  $('b', mw).textContent = working; mw.toggleAttribute('data-zero', !working); mw.hidden = !working && false;
  $('b', mn).textContent = S.approvals.size; mn.toggleAttribute('data-zero', !S.approvals.size);
  const active = [...S.tasks.values()].filter((t) => ['queued', 'running', 'waiting'].includes(t.status)).length;
  $('#task-count').textContent = active || ''; $('#tab-badge').hidden = !active;
  // usage rings
  const w = S.rateLimit?.unifiedWindows || {};
  for (const [sel, win, label] of [['#g-5h', w.five_hour, '5-hour'], ['#g-7d', w.seven_day, 'Weekly']]) {
    const g = $(sel); if (!win) continue; const u = Math.min(1, win.utilization || 0);
    $('.fill', g).setAttribute('stroke-dasharray', `${(94.25 * u).toFixed(2)} 95`);
    $('.v', g).textContent = `${Math.round(u * 100)}%`;
    g.classList.toggle('hot', u >= 0.75 && u < 0.92); g.classList.toggle('crit', u >= 0.92);
    g.title = `${label} plan usage · resets ${new Date(win.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
  }
  // capacity
  const c = S.capacity;
  if (c) {
    const gb = (c.freeMB / 1024).toFixed(1); const el = $('#cap');
    el.classList.toggle('tight', !!c.waiting); el.classList.toggle('throttled', c.throttled);
    $('#cap-v').textContent = c.waiting ? 'full' : `+${c.room}`; $('#cap-s').textContent = `${gb} GB free`;
    el.title = `Automatic: as many agents as the work needs while memory allows.\nRunning: ${c.running} agent(s), ${c.computers} computer(s).\nRoom for ~${c.room} more · ${gb} GB free.${c.throttled ? '\nPlan usage is high: one at a time.' : ''}${c.waiting ? `\nWaiting: ${c.waiting}.` : ''}`;
  }
  const p = $('#pause'); p.classList.toggle('paused', !!S.settings.paused);
  $('.lbl', p).textContent = S.settings.paused ? 'Paused' : 'Running';
  p.title = S.settings.paused ? 'Paused. Click to resume.' : 'Running. Click to pause new tasks.';
}
$('#pause').onclick = async () => { try { await api('/api/settings', { method: 'POST', body: { paused: !S.settings.paused } }); toast(S.settings.paused ? 'Resumed' : 'Paused: no new tasks will start'); } catch (e) { toast(e.message, true); } };
$('#m-working').onclick = () => setView('flow');
$('#m-needs').onclick = () => { const f = $('#approvals .ap'); if (!f) return; f.classList.add('open'); f.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); f.animate([{ transform: 'scale(1.03)' }, { transform: 'none' }], { duration: 300 }); };

// ═════════════════════════ views (mobile tabs, panels, scrim) ═════════════════════════
const VIEW_TITLES = { chat: 'Chat', flow: 'Flow', team: 'Team', tasks: 'Tasks' };
function setView(v) {
  if (!VIEW_TITLES[v]) return;
  S.view = v; $('#app').dataset.view = v; $('#view-title').textContent = VIEW_TITLES[v];
  $$('#tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (v === 'flow') requestAnimationFrame(() => { if (!fit.done) fit(false); refreshScreens(); });
  if (v === 'team') refreshScreens();
}
$('#tabbar').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { setView(b.dataset.view); closePanel(); } });

function openPanel() {
  if (!overlayPanel()) return;
  $('#agent-panel').classList.add('open'); $('#scrim').classList.add('on'); openPanel.at = performance.now();
}
function closePanel() { $('#agent-panel').classList.remove('open'); $('#agent-panel').style.removeProperty('--drag'); if (!$('#settings').classList.contains('open')) $('#scrim').classList.remove('on'); }
function openSettings() { renderSettings(); $('#settings').classList.add('open'); $('#scrim').classList.add('on'); openPanel.at = performance.now(); }
function closeSettings() { $('#settings').classList.remove('open'); if (!$('#agent-panel').classList.contains('open')) $('#scrim').classList.remove('on'); }
// ignore the 'ghost click' a tap fires ~300ms after the touch that opened a sheet
$('#scrim').onclick = () => { if (performance.now() - (openPanel.at || 0) < 450) return; closeSettings(); closePanel(); };
$('#open-settings').onclick = openSettings;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSettings(); closePanel(); $('#model-menu').hidden = true; } });
// drag the bottom sheet down to close it
(() => {
  const panel = $('#agent-panel'); let y0 = null, dy = 0;
  $('#sheet-handle').addEventListener('pointerdown', (e) => { y0 = e.clientY; dy = 0; panel.classList.add('dragging'); e.currentTarget.setPointerCapture(e.pointerId); });
  $('#sheet-handle').addEventListener('pointermove', (e) => { if (y0 === null) return; dy = Math.max(0, e.clientY - y0); panel.style.setProperty('--drag', `${dy}px`); });
  const end = () => { if (y0 === null) return; y0 = null; panel.classList.remove('dragging'); panel.style.removeProperty('--drag'); if (dy > 110) closePanel(); };
  $('#sheet-handle').addEventListener('pointerup', end); $('#sheet-handle').addEventListener('pointercancel', end);
})();
mqMid.addEventListener('change', () => { closePanel(); fit(true); });

// ═════════════════════════ flow engine ═════════════════════════
const COL = 282, ROW_GAP = 92;
let TARGET = {}, DISP = {};
const nodeW = (id) => (String(id).startsWith('bridge:') ? 200 : isChief(S.agents.get(id)) ? 262 : 232);
const H = (id) => S.heights[id] || 112;
const visibleAgents = () => [...S.agents.values()].filter((a) => inWf(a) && (!a.archived || S.showRetired));
// bridges touching this workflow, as {id:'bridge:<other>', other, dir}
const bridgeNodes = () => S.bridges.filter((b) => b.a === S.wf || b.b === S.wf).map((b) => {
  const other = b.a === S.wf ? b.b : b.a;
  const dir = b.mode === 'two-way' ? 'two-way' : b.a === S.wf ? 'send' : 'receive';
  return { id: `bridge:${other}`, other, dir, bridge: b };
}).filter((n) => wfById(n.other));

function autoLayout() {
  const vis = visibleAgents(); const ids = new Set(vis.map((a) => a.id));
  const kids = new Map(); const roots = [];
  for (const a of vis) (a.parent_id && ids.has(a.parent_id) ? (kids.get(a.parent_id) || kids.set(a.parent_id, []).get(a.parent_id)) : roots).push(a.id);
  const width = new Map();
  const w = (id) => { const c = kids.get(id) || []; const v = c.length ? c.reduce((s, k) => s + w(k), 0) : 1; width.set(id, v); return v; };
  roots.forEach(w);
  const pos = {}; const depthOf = {};
  const place = (id, left, depth) => {
    pos[id] = { x: (left + width.get(id) / 2) * COL }; depthOf[id] = depth;
    let l = left; for (const k of kids.get(id) || []) { place(k, l, depth + 1); l += width.get(k); }
  };
  let left = 0; for (const r of roots) { place(r, left, 0); left += width.get(r); }
  const shift = (left * COL) / 2;
  const rowH = []; for (const id in pos) rowH[depthOf[id]] = Math.max(rowH[depthOf[id]] || 0, H(id));
  const rowY = [0]; for (let d = 1; d < rowH.length; d++) rowY[d] = rowY[d - 1] + rowH[d - 1] + ROW_GAP;
  for (const id in pos) { pos[id].x -= shift; pos[id].y = rowY[depthOf[id]]; }
  return pos;
}
function computeTargets() {
  const auto = autoLayout(); TARGET = {}; for (const id in auto) TARGET[id] = S.manual[id] || auto[id];
  const c = TARGET[chiefId()]; if (!c) return;
  bridgeNodes().forEach((n, i) => { TARGET[n.id] = S.manual[`${S.wf}|${n.id}`] || { x: c.x - nodeW(chiefId()) / 2 - 170, y: c.y + i * 86 - (bridgeNodes().length - 1) * 43 }; });
}
function bridgeHTML(n) {
  const w = wfById(n.other);
  const label = { 'two-way': '⇄ two-way bridge', send: '→ sends work there', receive: '← receives work from there' }[n.dir];
  return `<div class="card"><div class="in"><span class="bi">${n.dir === 'two-way' ? '⇄' : n.dir === 'send' ? '→' : '←'}</span><div class="meta" style="min-width:0"><div class="name">${esc(w.icon)} ${esc(w.name)}</div><div class="role">${label}</div></div></div></div>`;
}

function nodeHTML(a) {
  const queued = [...S.tasks.values()].filter((t) => t.agent_id === a.id && t.status === 'queued').length;
  const status = a.archived ? 'retired' : a.status;
  const act = a.activity || (a.archived ? '' : a.status === 'idle' ? 'ready' : '');
  const ws = isCloud(a) ? '<span class="wsd cloud" title="Runs on Anthropic\'s cloud">☁</span>' : a.workstation === 'host' ? '<span class="wsd host" title="Works on this machine">⌂</span>'
    : `<span class="wsd ${a.ws_status}" title="${a.ws_mode === 'desktop' ? 'Desktop' : 'Light'} computer: ${({ running: 'awake', booting: 'booting', sleeping: 'asleep', none: 'not created yet' })[a.ws_status] || ''}">${a.ws_mode === 'desktop' ? '▣' : '◫'}</span>`;
  const screen = a.ws_status === 'running' && !a.archived ? `<div class="screen"><img data-screen="${esc(a.id)}" alt="" ${S.screens[a.id] ? `src="${S.screens[a.id]}"` : ''}><span class="live">● LIVE</span></div>` : '';
  return `<div class="card"><div class="in">
    <div class="nh"><div class="av" style="--h:${hue(a)}">${esc(a.icon)}</div>
      <div class="meta"><div class="name">${esc(a.name)}</div><div class="role">${esc(a.role)}</div></div>
      <div class="badges"><span class="badge kind-${a.kind}">${a.kind === 'oneoff' ? 'one-off' : a.kind}</span><span class="badge ${a.model === 'fable' ? 'fable' : ''}">${isCloud(a) ? 'routine' : esc(modelLabel(a))}</span></div></div>
    <div class="nstat"><span class="d"></span><span class="s">${status === 'waiting' ? 'needs you' : status}</span><span class="a">${esc(act)}</span>${ws}</div>
    ${screen}</div></div>
    ${queued ? `<span class="qbadge" title="${queued} queued">${queued}</span>` : ''}${a.archived ? '' : `<button class="add" title="Add an agent under ${esc(a.name)}" aria-label="Add agent">+</button>`}`;
}

function renderGraph() { if (renderGraph.queued) return; renderGraph.queued = true; requestAnimationFrame(() => { renderGraph.queued = false; const t = performance.now(); renderGraphNow(); const ms = performance.now() - t; if (ms > 50) note(`renderGraph ${Math.round(ms)}ms`); }); }
function renderGraphNow() {
  const host = $('#nodes'); const seen = new Set();
  computeTargets();
  for (const a of visibleAgents()) {
    seen.add(a.id);
    let el = host.querySelector(`.node[data-id="${CSS.escape(a.id)}"]`);
    if (!el || el.classList.contains('leave')) {
      el = document.createElement('div'); el.dataset.id = a.id; host.appendChild(el);
      // newly spawned agents emerge from their manager; on first render / tab switch they just appear in place
      const from = renderGraph.ready && a.parent_id && DISP[a.parent_id] ? { x: DISP[a.parent_id].x, y: DISP[a.parent_id].y + H(a.parent_id) * 0.5 } : null;
      DISP[a.id] = from || { ...(TARGET[a.id] || { x: 0, y: 0 }) };
      if (renderGraph.ready && !reduced) { el.classList.add('enter'); setTimeout(() => el.classList.remove('enter'), 800); }
    }
    const cls = `node ${a.archived ? 'retired' : a.status} ${a.kind === 'chief' ? 'chief' : ''} ${S.selected === a.id ? 'sel' : ''}`;
    const keep = ['enter', 'hit', 'shake'].filter((c) => el.classList.contains(c)).join(' ');
    el.className = `${cls} ${keep}`.trim();
    el.style.setProperty('--h', hue(a));
    const html = nodeHTML(a); if (el._html !== html) { el.innerHTML = html; el._html = html; }
  }
  for (const n of bridgeNodes()) {
    seen.add(n.id); const w = wfById(n.other);
    let el = host.querySelector(`.node[data-id="${CSS.escape(n.id)}"]`);
    if (!el) { el = document.createElement('div'); el.dataset.id = n.id; host.appendChild(el); DISP[n.id] = { ...(TARGET[n.id] || { x: 0, y: 0 }) }; if (renderGraph.ready && !reduced) { el.classList.add('enter'); setTimeout(() => el.classList.remove('enter'), 800); } }
    el.className = `node bridge ${el.classList.contains('enter') ? 'enter' : ''}`.trim(); el.style.setProperty('--h', w.hue ?? 195);
    const html = bridgeHTML(n); if (el._html !== html) { el.innerHTML = html; el._html = html; }
  }
  for (const el of $$('.node', host)) {
    if (!seen.has(el.dataset.id) && !el.classList.contains('leave')) {
      el.classList.add('leave'); const id = el.dataset.id;
      setTimeout(() => { el.remove(); if (!S.agents.get(id) || !visibleAgents().some((a) => a.id === id)) delete DISP[id]; kick(); autoFrame(); }, 450);
    }
  }
  let changed = false;
  for (const el of $$('.node:not(.leave)', host)) { const h = el.offsetHeight; if (h && Math.abs((S.heights[el.dataset.id] || 0) - h) > 2) { S.heights[el.dataset.id] = h; changed = true; } }
  if (changed) computeTargets();
  if ($$('img[data-screen]:not([src])', host).length) { clearTimeout(renderGraph.st); renderGraph.st = setTimeout(refreshScreens, 200); }
  syncEdges(); kick(); renderGraph.ready = true;
}

// edges: one gradient path per parent→child link, with sparks while the child works
const EDGES = new Map();
const NS = 'http://www.w3.org/2000/svg';
function edgeD(pid, cid) {
  const p = DISP[pid], c = DISP[cid]; if (!p || !c) return null;
  const x1 = p.x, y1 = p.y + H(pid), x2 = c.x, y2 = c.y;
  const dy = Math.max(40, Math.abs(y2 - y1) * 0.5);
  return { d: `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`, x1, y1, x2, y2 };
}
function bridgeD(cid, bid) {
  const p = DISP[cid], c = DISP[bid]; if (!p || !c) return null;
  const x1 = p.x - nodeW(cid) / 2, y1 = p.y + H(cid) / 2, x2 = c.x + nodeW(bid) / 2, y2 = c.y + H(bid) / 2;
  return { d: `M${x1},${y1} C${x1 - 70},${y1} ${x2 + 70},${y2} ${x2},${y2}`, x1, y1, x2, y2 };
}
function syncEdges() {
  const want = new Map();
  for (const a of visibleAgents()) if (a.parent_id && visibleAgents().some((p) => p.id === a.parent_id)) want.set(a.id, a);
  for (const n of bridgeNodes()) want.set(n.id, { id: n.id, bridge: n, parent_id: chiefId(), hue: wfById(n.other)?.hue ?? 195 });
  for (const [id, e] of EDGES) if (!want.has(id)) { e.path.remove(); e.grad.remove(); e.sparks.forEach((s) => s.remove()); EDGES.delete(id); }
  for (const [id, a] of want) {
    let e = EDGES.get(id);
    if (!e) {
      const grad = document.createElementNS(NS, 'linearGradient'); grad.id = `g-${id}`; grad.setAttribute('gradientUnits', 'userSpaceOnUse');
      grad.innerHTML = '<stop offset="0"/><stop offset="1"/>'; $('#edge-defs').appendChild(grad);
      const path = document.createElementNS(NS, 'path'); path.id = `e-${id.replace(':', '_')}`; path.setAttribute('class', a.bridge ? 'edge bridge-edge' : 'edge'); path.setAttribute('stroke', `url(#g-${id.replace(':', '_')})`);
      grad.id = `g-${id.replace(':', '_')}`;
      $('#edge-layer').appendChild(path);
      e = { path, grad, sparks: [], active: false }; EDGES.set(id, e);
    }
    const parent = S.agents.get(a.parent_id);
    const [s0, s1] = e.grad.children;
    s0.setAttribute('stop-color', `hsl(${hue(parent)} 90% 66%)`); s1.setAttribute('stop-color', `hsl(${hue(a)} 90% 66%)`);
    const active = !a.bridge && !a.archived && busy(a);
    e.path.classList.toggle('active', active); e.path.classList.toggle('ghost', !!a.archived);
    if (active && !e.active && !reduced) {
      e.sparks = [0, 0.55, 1.1].map((delay) => {
        const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', '3.2'); c.setAttribute('class', 'spark'); c.setAttribute('fill', `hsl(${hue(a)} 95% 72%)`);
        c.innerHTML = `<animateMotion dur="1.65s" begin="${delay}s" repeatCount="indefinite" calcMode="spline" keyPoints="0;1" keyTimes="0;1" keySplines=".45 0 .55 1"><mpath href="#e-${id}"/></animateMotion>`;
        $('#edge-layer').appendChild(c); return c;
      });
    } else if (!active && e.active) { e.sparks.forEach((s) => s.remove()); e.sparks = []; }
    e.active = active;
  }
  drawEdges();
}
function drawEdges() {
  for (const [id, e] of EDGES) {
    let g;
    if (id.startsWith('bridge:')) g = bridgeD(chiefId(), id);
    else { const a = S.agents.get(id); g = a && edgeD(a.parent_id, id); }
    if (!g) continue;
    e.path.setAttribute('d', g.d);
    e.grad.setAttribute('x1', g.x1); e.grad.setAttribute('y1', g.y1); e.grad.setAttribute('x2', g.x2); e.grad.setAttribute('y2', g.y2 + 0.01);
  }
}

// position animation: nodes glide to their targets; edges follow every frame
let animating = false;
function kick() { if (!animating) { animating = true; requestAnimationFrame(step); } }
function step() {
  let moving = false;
  for (const el of $$('#nodes .node')) {
    const id = el.dataset.id; const t = TARGET[id]; const d = DISP[id] || (DISP[id] = t ? { ...t } : { x: 0, y: 0 });
    if (t && (!drag || drag.node !== id)) {
      const dx = t.x - d.x, dy = t.y - d.y;
      if (Math.abs(dx) + Math.abs(dy) > 0.4 && !reduced) { d.x += dx * 0.16; d.y += dy * 0.16; moving = true; } else { d.x = t.x; d.y = t.y; }
    }
    el.style.transform = `translate3d(${d.x - nodeW(id) / 2}px,${d.y}px,0)`;
  }
  drawEdges();
  if (moving) requestAnimationFrame(step); else animating = false;
}
function nodeFx(id, cls) { const el = $(`.node[data-id="${CSS.escape(id)}"]`); if (!el || reduced) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); setTimeout(() => el.classList.remove(cls), 600); }
function tickActivity(id) { const a = $(`.node[data-id="${CSS.escape(id)}"] .nstat .a`); if (a && !reduced) { a.classList.remove('tick'); void a.offsetWidth; a.classList.add('tick'); } }
function burst(id, color) {
  const d = DISP[id]; if (!d || reduced) return;
  for (const cls of ['burst', 'burst b2']) {
    const b = document.createElement('div'); b.className = cls; b.style.cssText = `left:${d.x}px;top:${d.y + H(id) / 2}px;--c:${color}`;
    $('#fx').appendChild(b); setTimeout(() => b.remove(), 1200);
  }
  nodeFx(id, 'hit');
}
// a glowing comet carrying a task (or result) between two agents
function comet(from, to, type, taskId) {
  const a = DISP[from], b = DISP[to]; if (!a || !b || reduced) return;
  const viaBridge = String(from).startsWith('bridge:') || String(to).startsWith('bridge:');
  const down = b.y > a.y + 10;
  const x1 = a.x, y1 = down ? a.y + H(from) : a.y, x2 = b.x, y2 = down ? b.y : b.y + H(to);
  const flat = Math.abs(y2 - y1) < 30;
  const dy = Math.max(60, Math.abs(y2 - y1) * 0.5) * (down || flat ? 1 : -1);
  const side = (id, p, other) => (p.x > other.x ? p.x - nodeW(id) / 2 : p.x + nodeW(id) / 2);
  const d = viaBridge ? `M${side(from, a, b)},${a.y + H(from) / 2} C${(side(from, a, b) + side(to, b, a)) / 2},${a.y + H(from) / 2} ${(side(from, a, b) + side(to, b, a)) / 2},${b.y + H(to) / 2} ${side(to, b, a)},${b.y + H(to) / 2}`
    : flat ? `M${x1},${a.y + H(from)} C${x1},${a.y + H(from) + 110} ${x2},${b.y + H(to) + 110} ${x2},${b.y + H(to)}` : `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
  const color = type === 'report' ? 'var(--mint)' : String(from).startsWith('bridge:') ? `hsl(${wfById(from.slice(7))?.hue ?? 195} 95% 70%)` : `hsl(${hue(S.agents.get(from))} 95% 70%)`;
  const g = document.createElementNS(NS, 'g'); g.setAttribute('filter', 'url(#glow)');
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke', color); path.setAttribute('stroke-width', '2'); path.setAttribute('stroke-opacity', '0');
  g.appendChild(path);
  const dots = [7, 5.2, 4, 3, 2.2, 1.5].map((r, i) => { const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', r); c.setAttribute('fill', color); c.setAttribute('opacity', 1 - i * 0.15); g.appendChild(c); return c; });
  const label = document.createElementNS(NS, 'text'); label.textContent = type === 'report' ? '↩ result' : `#${taskId}`; label.setAttribute('class', 'comet-label'); label.setAttribute('fill', color);
  label.setAttribute('font-size', '11'); label.setAttribute('font-family', 'JetBrains Mono, monospace'); label.setAttribute('font-weight', '700'); g.appendChild(label);
  $('#pulse-layer').appendChild(g);
  const len = path.getTotalLength(); const dur = 1350; const t0 = performance.now();
  const step2 = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    path.setAttribute('stroke-opacity', String(0.32 * Math.sin(Math.PI * k)));
    dots.forEach((c, i) => { const kk = Math.max(0, k - i * 0.03); const e = kk < 0.5 ? 4 * kk ** 3 : 1 - (-2 * kk + 2) ** 3 / 2; const p = path.getPointAtLength(e * len); c.setAttribute('cx', p.x); c.setAttribute('cy', p.y); if (i === 0) { label.setAttribute('x', p.x + 11); label.setAttribute('y', p.y - 9); } });
    label.setAttribute('opacity', String(Math.min(1, Math.sin(Math.PI * k) * 2)));
    if (k < 1) requestAnimationFrame(step2); else { g.remove(); burst(to, color); }
  };
  requestAnimationFrame(step2);
}

// camera: pan / zoom / pinch with smooth tweening
const vp = $('#viewport'), world = $('#world');
let V = { x: 0, y: 0, z: 1 };
function applyView() {
  world.style.transform = `translate3d(${V.x}px,${V.y}px,0) scale(${V.z})`;
  vp.style.setProperty('--gx', `${V.x}px`); vp.style.setProperty('--gy', `${V.y}px`); vp.style.setProperty('--grid', `${24 * V.z}px`);
}
let camAnim = 0;
function animateView(to, ms = 600) {
  cancelAnimationFrame(camAnim);
  if (reduced || ms === 0) { V = to; return applyView(); }
  const from = { ...V }; const t0 = performance.now();
  const f = (t) => { const k = Math.min(1, (t - t0) / ms); const e = 1 - (1 - k) ** 3;
    V = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, z: from.z + (to.z - from.z) * e }; applyView();
    if (k < 1) camAnim = requestAnimationFrame(f); };
  camAnim = requestAnimationFrame(f);
}
function boundsOf(ids) {
  const xs = [], ys = [];
  for (const id of ids) { const t = TARGET[id]; if (!t) continue; xs.push(t.x - nodeW(id) / 2, t.x + nodeW(id) / 2); ys.push(t.y, t.y + H(id)); }
  return xs.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } : null;
}
function fit(animated = true, ids = Object.keys(TARGET)) {
  const b = boundsOf(ids); const r = vp.getBoundingClientRect(); if (!b || !r.width) return;
  fit.done = true;
  const padX = isMobile() ? 24 : 60, padTop = isMobile() ? 30 : 76, padBot = isMobile() ? 90 : 60;
  const z = Math.max(0.3, Math.min(1.15, Math.min((r.width - padX * 2) / (b.maxX - b.minX), (r.height - padTop - padBot) / (b.maxY - b.minY))));
  const to = { z, x: r.width / 2 - ((b.minX + b.maxX) / 2) * z, y: padTop + (r.height - padTop - padBot) / 2 - ((b.minY + b.maxY) / 2) * z };
  animated ? animateView(to) : ((V = to), applyView());
}
// keep newly spawned agents in view
function focusNodes(ids) {
  const r = vp.getBoundingClientRect(); if (!r.width) return;
  const b = boundsOf(ids); if (!b) return;
  const out = b.minX * V.z + V.x < 0 || b.maxX * V.z + V.x > r.width || b.minY * V.z + V.y < 0 || b.maxY * V.z + V.y > r.height;
  if (out) fit(true);
}
const ptrs = new Map(); let drag = null, pinch = null, lastTap = 0, userCamAt = 0;
// re-center when the team grows or shrinks, unless the user moved the camera recently
function autoFrame() { clearTimeout(autoFrame.t); autoFrame.t = setTimeout(() => { if (Date.now() - userCamAt > 8000) fit(true); }, 250); }
vp.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.add')) return;
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); vp.setPointerCapture(e.pointerId); cancelAnimationFrame(camAnim);
  if (ptrs.size === 2) {
    const [p1, p2] = [...ptrs.values()]; drag = null;
    pinch = { d: Math.hypot(p1.x - p2.x, p1.y - p2.y), mx: (p1.x + p2.x) / 2, my: (p1.y + p2.y) / 2, v: { ...V } };
    return;
  }
  const node = e.target.closest('.node');
  drag = { node: node?.dataset.id, sx: e.clientX, sy: e.clientY, v: { ...V }, moved: false, start: node ? { ...DISP[node.dataset.id] } : null };
  if (!node) vp.classList.add('panning');
});
vp.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId)) return; ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && ptrs.size >= 2) {
    const [p1, p2] = [...ptrs.values()]; const r = vp.getBoundingClientRect();
    const d = Math.hypot(p1.x - p2.x, p1.y - p2.y), mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2;
    const z = Math.max(0.25, Math.min(2.2, pinch.v.z * (d / pinch.d)));
    const wx = (pinch.mx - r.left - pinch.v.x) / pinch.v.z, wy = (pinch.my - r.top - pinch.v.y) / pinch.v.z;
    V = { z, x: mx - r.left - wx * z, y: my - r.top - wy * z }; userCamAt = Date.now(); applyView(); return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!drag.moved && Math.hypot(dx, dy) > 6) drag.moved = true;
  if (!drag.moved) return;
  if (drag.node) { const p = { x: drag.start.x + dx / V.z, y: drag.start.y + dy / V.z }; DISP[drag.node] = p; S.manual[drag.node] = { ...p }; TARGET[drag.node] = { ...p }; kick(); }
  else { V = { ...V, x: drag.v.x + dx, y: drag.v.y + dy }; userCamAt = Date.now(); applyView(); }
});
function endPtr(e) {
  ptrs.delete(e.pointerId); vp.classList.remove('panning');
  if (pinch) { if (ptrs.size < 2) pinch = null; drag = null; return; }
  if (!drag) return;
  const d = drag; drag = null;
  if (d.moved && d.node?.startsWith('bridge:')) { S.manual[`${S.wf}|${d.node}`] = S.manual[d.node]; delete S.manual[d.node]; }
  if (d.moved && d.node) store.set('relay.positions', S.manual);
  if (!d.moved && d.node?.startsWith('bridge:')) { switchWorkflow(d.node.slice(7)); return; }
  if (!d.moved && d.node) { selectAgent(d.node); openPanel(); }
  if (!d.moved && !d.node) {
    const now = performance.now();
    if (now - lastTap < 320) fit(true); else if (overlayPanel()) closePanel();
    lastTap = now;
  }
}
vp.addEventListener('pointerup', endPtr); vp.addEventListener('pointercancel', endPtr);
vp.addEventListener('wheel', (e) => {
  e.preventDefault(); cancelAnimationFrame(camAnim); userCamAt = Date.now();
  const r = vp.getBoundingClientRect(); const mx = e.clientX - r.left, my = e.clientY - r.top;
  if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 0.6) { V = { ...V, x: V.x - e.deltaX, y: V.y - e.deltaY }; return applyView(); }
  const z = Math.max(0.25, Math.min(2.2, V.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));
  V = { z, x: mx - ((mx - V.x) / V.z) * z, y: my - ((my - V.y) / V.z) * z }; applyView();
}, { passive: false });
$('#nodes').addEventListener('click', (e) => { const b = e.target.closest('.add'); if (b) openNewAgent(b.closest('.node').dataset.id); });
$('#fit').onclick = () => fit(true);
$('#relayout').onclick = () => { S.manual = {}; store.set('relay.positions', {}); computeTargets(); kick(); setTimeout(() => fit(true), 50); };
$('#show-retired').onclick = (e) => { S.showRetired = !S.showRetired; e.currentTarget.setAttribute('aria-pressed', S.showRetired); renderGraph(); setTimeout(() => fit(true), 60); };
new ResizeObserver(() => { if (S.view === 'flow' || !isMobile()) fit(false); }).observe(vp);

// live screen thumbnails (only for visible images)
async function refreshScreens() {
  if (document.hidden) return;
  const imgs = $$('img[data-screen]').filter((i) => i.offsetParent !== null);
  const ids = [...new Set(imgs.map((i) => i.dataset.screen))];
  await Promise.all(ids.map(async (id) => {
    try {
      const w = Math.max(480, ...imgs.filter((i) => i.dataset.screen === id).map((i) => Number(i.dataset.w) || 0));
      const r = await fetch(`/api/agents/${encodeURIComponent(id)}/screen.jpg?w=${w}&t=${Date.now()}`); if (!r.ok) return;
      const url = URL.createObjectURL(await r.blob()); const old = S.screens[id];
      S.screens[id] = url; $$(`img[data-screen="${CSS.escape(id)}"]`).forEach((i) => (i.src = url));
      if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
    } catch {}
  }));
}
setInterval(refreshScreens, 3000);

// ═════════════════════════ team list (mobile) ═════════════════════════
function renderTeam() {
  const host = $('#team-list');
  host.innerHTML = treeOrder(live()).map(([a, depth]) => `
    <button class="tm ${a.status} depth-${Math.min(depth, 3)}" data-id="${esc(a.id)}" style="--h:${hue(a)}">
      <div class="av" style="--h:${hue(a)}">${esc(a.icon)}</div>
      <div class="meta"><div class="nm">${esc(a.name)} <span class="model-pill ${a.model === 'fable' ? 'fable' : ''}">${esc(modelLabel(a))}</span></div>
        <div class="ac"><span class="s">${a.status === 'waiting' ? 'needs you' : esc(a.status)}</span>${esc(a.activity || a.role)}</div></div>
      ${a.ws_status === 'running' ? `<div class="thumb"><img data-screen="${esc(a.id)}" alt="" ${S.screens[a.id] ? `src="${S.screens[a.id]}"` : ''}></div>` : ''}
    </button>`).join('') || '<div class="empty-note">No agents yet.</div>';
}
$('#team-list').addEventListener('click', (e) => { const b = e.target.closest('.tm'); if (b) { selectAgent(b.dataset.id); openPanel(); } });

// ═════════════════════════ chat ═════════════════════════
async function selectAgent(id) {
  if (!S.agents.has(id) || !inWf(S.agents.get(id))) id = chiefId();
  const changed = S.selected !== id;
  S.selected = id; store.set('relay.sel', id); S.selByWf[S.wf] = id; store.set('relay.selByWf', S.selByWf);
  renderGraph(); renderStrip(); renderChatHead(); renderPanel(true);
  if (!changed && S.events.has(id) && $('#feed').childElementCount) return;
  $('#feed').innerHTML = '';
  if (!S.events.has(id)) { try { S.events.set(id, await api(`/api/agents/${encodeURIComponent(id)}/events`)); } catch { S.events.set(id, []); } }
  if (S.selected === id) renderFeed();
}
function renderStrip() {
  $('#strip').innerHTML = treeOrder(live()).map(([a]) => `<button data-id="${esc(a.id)}" class="${a.id === S.selected ? 'on' : ''}" style="--h:${hue(a)}" title="${esc(a.role)}">
    <span class="av" style="--h:${hue(a)}">${esc(a.icon)}</span><i class="sd ${a.status}"></i>${esc(isChief(a) ? 'Chief' : a.name)}</button>`).join('');
  $('#strip').hidden = live().length < 2;
}
$('#strip').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) selectAgent(b.dataset.id); });
function renderChatHead() {
  const a = S.agents.get(S.selected); if (!a) return;
  $('#chat-who').innerHTML = `<div class="av" style="--h:${hue(a)}">${esc(a.icon)}</div><div class="meta"><b>${esc(a.name)} ${a.archived || isCloud(a) ? '' : `<button class="model-pill ${a.model === 'fable' ? 'fable' : ''}" id="model-pill" title="Change model">${esc(modelLabel(a))} ▾</button>`}</b><small>${a.archived ? 'retired' : busy(a) ? esc(a.activity || 'working…') : esc(a.role)}</small></div>`;
  const m = $('#msg');
  m.placeholder = a.archived ? 'This agent is retired' : isChief(a) ? `Tell the ${S.wf === 'main' ? '' : `${wfById(S.wf)?.name} `}Chief what you need…` : `Give ${a.name} a task directly…`;
  m.disabled = !!a.archived;
  m.setAttribute('enterkeyhint', isMobile() ? 'enter' : 'send');
  renderSuggest();
}
$('#chat-info').onclick = () => { if (overlayPanel()) openPanel(); else { setTab('overview'); $('#agent-panel').animate([{ boxShadow: '0 0 0 3px #c4ff4d66' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 700 }); } };

const SUGGEST = [
  'Build me a research team and compare the 3 best home NAS options under $600',
  'Plan a 4-day trip to Tokyo in spring: flights, hotels, itinerary',
  'Set up a standing Inbox agent and a Research agent',
];
function renderSuggest() {
  const list = S.events.get(S.selected);
  $('#suggest').innerHTML = isChief(S.agents.get(S.selected)) && list && !list.length ? SUGGEST.map((s) => `<button type="button">${esc(s)}</button>`).join('') : '';
}
$('#suggest').onclick = (e) => { const b = e.target.closest('button'); if (b) { $('#msg').value = b.textContent; $('#msg').focus(); autosize(); } };

function renderFeed() {
  const feed = $('#feed'); feed.innerHTML = '';
  const list = S.events.get(S.selected) || [];
  if (!list.length) {
    const a = S.agents.get(S.selected);
    feed.innerHTML = `<div class="empty"><div class="orb"></div><div class="big">${isChief(a) ? `What should ${S.wf === 'main' ? 'the team' : esc(wfById(S.wf)?.name)} work on?` : `${esc(a?.name)} is ready.`}</div>${isChief(a) ? 'The Chief plans the work, builds the agents it needs and reports back. Watch it happen in Flow.' : 'Send a direct task, or let the Chief delegate to it.'}</div>`;
  }
  for (const ev of list) appendEvent(ev, false);
  renderTyping(); renderSuggest();
  feed.style.scrollBehavior = 'auto'; feed.scrollTop = feed.scrollHeight; feed.style.scrollBehavior = '';
}
function toolGroup(feed) {
  const last = [...feed.children].filter((c) => !c.classList.contains('typing')).pop();
  if (last?.classList.contains('tools')) return last;
  const g = document.createElement('details'); g.className = 'tools'; g.innerHTML = '<summary><span class="n">0</span> steps <span class="last"></span></summary><ol></ol>';
  feed.appendChild(g); return g;
}
function appendEvent(ev, isLive) {
  const feed = $('#feed'); $('.empty', feed)?.remove();
  const d = ev.data || {}; let html = '';
  const peer = (id) => `<span>${esc(S.agents.get(id)?.icon || '•')} ${esc(nameOf(id))}</span>`;
  const near = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160;
  const typing = $('.typing', feed); typing?.remove();
  if (ev.kind === 'tool' || ev.kind === 'tool_error') {
    const g = toolGroup(feed); const n = $('.n', g);
    const li = document.createElement('li');
    if (ev.kind === 'tool') li.innerHTML = `<b>${esc(d.name)}</b> ${esc(d.detail)}`; else { li.className = 'err'; li.textContent = `✕ ${d.text}`; }
    $('ol', g).appendChild(li); n.textContent = Number(n.textContent) + 1;
    $('.last', g).textContent = ev.kind === 'tool' ? `· ${d.name} ${d.detail}` : '· error';
    if (isLive) g.classList.add('live');
  } else {
    switch (ev.kind) {
      case 'user_msg': html = `${d.files?.length ? userFiles(d) : ''}${d.text ? `<div class="msg user${d.live ? ' live' : ''}">${esc(d.text)}</div>` : ''}${d.live ? '<div class="live-tag">↳ sent while working</div>' : ''}`; break;
      case 'text': html = `<div class="msg agent md ${d.sub ? 'sub' : ''}">${md(d.text)}</div>`; break;
      case 'task_in': { const a = S.agents.get(d.from); html = `<div class="card-ev" style="--h:${hue(a)}"><div class="t">⇣ Task #${d.task} from ${peer(d.from)}</div><div class="b">${esc(d.text)}</div></div>`; break; }
      case 'report_in': { const m = /\[Result from [^(]+\(([^)]+)\)/.exec(d.text); html = `<div class="card-ev done"><div class="t">↩ Result from ${m ? peer(m[1]) : 'teammate'}</div><div class="b">${esc(d.text.replace(/^\[[^\]]*\]\n?/, ''))}</div></div>`; break; }
      case 'delegate': { const a = S.agents.get(d.to); html = `<div class="card-ev" style="--h:${hue(a)}"><div class="t">→ Delegated #${d.task} to ${peer(d.to)}</div><div class="b">${esc(d.text)}</div></div>`; break; }
      case 'spawn': html = `<div class="chip ok"><b>✦ created</b><span>${esc(S.agents.get(d.child)?.icon || '')} ${esc(d.name)} · ${d.workstation === 'host' ? '⌂ this machine' : '▣ own computer'}${d.by === 'user' ? ' (by you)' : ''}</span></div>`; break;
      case 'cloud': html = `<div class="chip ok"><b>☁ cloud session started</b><span>${d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">watch it on claude.ai ↗</a>` : ''}</span></div>`; break;
      case 'files': {
        // consecutive files from the same agent join one block
        const last = [...feed.children].filter((c) => !c.classList.contains('typing')).pop();
        if (last?.classList.contains('files') && last.dataset.from === d.from) {
          const tmp = document.createElement('div'); tmp.innerHTML = filesCard(d);
          for (const card of $$('.fcard', tmp)) last.appendChild(card);
          const who = S.agents.get(d.from);
          $('.files-h', last).innerHTML = `📎 ${$$('.fcard', last).length} files from ${esc(who?.icon || '')} ${esc(who?.name || 'an agent')}`;
          if (typing) feed.appendChild(typing);
          if (!isLive || near) feed.scrollTop = feed.scrollHeight;
          return;
        }
        html = filesCard(d); break;
      }
      case 'schedule': html = `<div class="chip ok"><b>⏰ scheduled</b><span>${esc(nameOf(d.agent))} · ${esc(d.label)} · ${esc(d.task)}</span></div>`; break;
      case 'approval': html = `<div class="chip ${/allow|answer/.test(d.status) ? 'ok' : 'err'}"><b>${d.kind === 'question' ? 'answer' : esc(String(d.tool).replace(/^mcp__/, ''))}</b><span>${esc(d.status)}${d.answer ? ` · ${esc(d.answer)}` : ''}</span></div>`; break;
      case 'waiting': html = `<div class="divider">⏳ ${esc(d.text)} · ${ago(ev.ts)}</div>`; break;
      case 'done': html = `<div class="divider">✓ task #${d.task} complete · ${ago(ev.ts)}</div>`; break;
      case 'failed': html = `<div class="card-ev fail"><div class="t">✕ Task #${d.task} failed</div><div class="b">${esc(d.text)}</div></div>`; break;
      case 'system': html = `<div class="divider">${esc(d.text)}</div>`; break;
      default: if (typing) feed.appendChild(typing); return;
    }
    feed.insertAdjacentHTML('beforeend', html);
    if (isLive) feed.lastElementChild?.classList.add('live');
  }
  if (isLive) renderTyping(); else if (typing) feed.appendChild(typing);
  if (!isLive || near) feed.scrollTop = feed.scrollHeight;
}
$('#feed').addEventListener('click', (e) => { const b = e.target.closest('.card-ev .b'); if (b) b.classList.toggle('open'); });
function renderTyping() {
  const feed = $('#feed'); const a = S.agents.get(S.selected);
  const on = a && a.status === 'working'; let t = $('.typing', feed);
  if (on) {
    if (!t) { t = document.createElement('div'); t.className = 'typing'; t.innerHTML = '<span class="dots"><i></i><i></i><i></i></span><span class="tx"></span>'; feed.appendChild(t); feed.scrollTop = feed.scrollHeight; }
    else if (t !== feed.lastElementChild) feed.appendChild(t);
    $('.tx', t).textContent = a.activity || '';
  } else t?.remove();
}
const msg = $('#msg');
function autosize() { msg.style.height = 'auto'; msg.style.height = Math.min(160, msg.scrollHeight) + 'px'; }
msg.addEventListener('input', autosize);
msg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isMobile()) { e.preventDefault(); $('#composer').requestSubmit(); } });
$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault(); const text = msg.value.trim();
  if (ATT.some((f) => f.uploading)) return toast('Still uploading…');
  const files = ATT.filter((f) => f.rel).map((f) => ({ rel: f.rel }));
  if (!text && !files.length) return;
  if (/\b(password|passcode|passwd|sudo pass|pw)\b\s*(is|:|=)?\s*\S{4,}|\b(sk-[a-z]{2,4}-[\w-]{16,}|ghp_\w{20,}|AKIA[0-9A-Z]{16})/i.test(text)
    && !confirm('This looks like it contains a password or key. Messages are saved in the chat history.\n\nSafer: ask the agent to request it with a hidden field (it will ask you securely). Send anyway?')) return;
  msg.value = ''; autosize();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  const sentAtt = ATT.splice(0); renderTray();
  try { const r = await api(`/api/agents/${encodeURIComponent(S.selected)}/message`, { method: 'POST', body: { text, files } }); if (r.injected) toast('Sent to the agent while it works'); }
  catch (err) { toast(err.message, true); msg.value = text; ATT.push(...sentAtt); renderTray(); }
});

// model menu (chat header + anywhere with [data-model-for])
document.addEventListener('click', async (e) => {
  const menu = $('#model-menu');
  const pick = e.target.closest('#model-menu [data-model]');
  if (pick) {
    menu.hidden = true; const a = S.agents.get(menu.dataset.agent);
    try { await patchAgent(a.id, { model: pick.dataset.model }); toast(`${a.name} → ${pick.dataset.model}. Applies from its next task.`); } catch (err) { toast(err.message, true); }
    return;
  }
  const pill = e.target.closest('#model-pill');
  if (pill) {
    const a = S.agents.get(S.selected); const r = pill.getBoundingClientRect();
    const fb = S.models && !S.models.fableAvailable ? `<div class="menu-note">Fable allowance used up until ${new Date(S.models.fableUntil).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}. Fable agents use ${esc(S.models.fallback)} until then.</div>` : '';
    menu.dataset.agent = a.id;
    const groups = {}; for (const m of catalog()) (groups[m.provider] ||= []).push(m);
    menu.innerHTML = `<div class="menu-h">Model for ${esc(a.name)}</div>${fb}` + Object.entries(groups).map(([p, ms]) => `${Object.keys(groups).length > 1 ? `<div class="menu-h">${PROV_NAME[p] || p}</div>` : ''}${ms.map((m) => `<button data-model="${esc(m.id)}" class="${a.model === m.id ? 'on' : ''}"><b>${esc(m.label)}${m.use === 'limited' ? ' <em class="exp">limited</em>' : ''}</b><span>${esc(m.note || '')}</span>${a.model === m.id ? '<i>✓</i>' : ''}</button>`).join('')}`).join('');
    menu.style.left = Math.max(12, Math.min(r.left, innerWidth - 282)) + 'px'; menu.style.top = r.bottom + 8 + 'px'; menu.hidden = !menu.hidden;
    return;
  }
  if (!e.target.closest('#model-menu')) menu.hidden = true;
});

// ═════════════════════════ files in chat (artifacts) ═════════════════════════
const fileUrl = (f, wf, dl) => `/api/files?wf=${encodeURIComponent(wf)}&p=${encodeURIComponent(f.rel)}${dl ? '&dl=1' : ''}`;
const fsize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);
const FICON = { image: '🖼', table: '▦', markdown: '📝', html: '🌐', pdf: '📄', text: '⌨', file: '📦' };
function parseCSV(text, sep) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length && rows.length < 2000; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c !== ''));
}
const tableHTML = (rows, maxR, maxC) => `<table><thead><tr>${(rows[0] || []).slice(0, maxC).map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1, maxR + 1).map((r) => `<tr>${r.slice(0, maxC).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
function filesCard(d) {
  const from = S.agents.get(d.from);
  return `<div class="files" data-from="${esc(d.from)}"><div class="files-h">📎 ${d.files.length > 1 ? `${d.files.length} files` : 'File'} from ${esc(from?.icon || '')} ${esc(from?.name || 'an agent')}</div>
    ${d.files.map((f) => `<div class="fcard k-${f.kind}" data-wf="${esc(d.wf)}" data-rel="${esc(f.rel)}" data-kind="${f.kind}" data-name="${esc(f.name)}">
      <div class="fprev" data-fopen>${f.kind === 'image' ? `<img loading="lazy" src="${fileUrl(f, d.wf)}" alt="${esc(f.name)}">` : f.kind === 'html' ? `<iframe sandbox="allow-scripts" loading="lazy" src="${fileUrl(f, d.wf)}" title="${esc(f.name)}"></iframe><span class="fshield"></span>` : ['table', 'markdown', 'text'].includes(f.kind) ? '<div class="fload">Loading preview…</div>' : `<div class="fbig">${FICON[f.kind]}</div>`}</div>
      <div class="fmeta"><span class="ficon">${FICON[f.kind]}</span><div class="fname"><b>${esc(f.title || f.name)}</b><small>${esc(f.title ? f.name + ' · ' : '')}${fsize(f.size)}</small></div>
        <button class="btn sm" data-fopen>Open</button><a class="btn sm icon" href="${fileUrl(f, d.wf, true)}" download="${esc(f.name)}" title="Download" aria-label="Download">⬇</a></div></div>`).join('')}</div>`;
}
// fill in text-based previews after a card is added
async function hydrateFiles(root) {
  for (const c of $$('.fcard:not([data-done])', root)) {
    c.dataset.done = '1'; const kind = c.dataset.kind; if (!['table', 'markdown', 'text'].includes(kind)) continue;
    const box = $('.fprev', c);
    try {
      const r = await fetch(fileUrl({ rel: c.dataset.rel }, c.dataset.wf)); if (!r.ok) throw new Error();
      const text = (await r.text()).slice(0, 200000);
      if (kind === 'table') { const rows = parseCSV(text, /\.tsv$/i.test(c.dataset.name) ? '\t' : ','); box.innerHTML = `<div class="ftable">${tableHTML(rows, 6, 6)}</div><div class="fmore">${rows.length - 1} rows × ${(rows[0] || []).length} columns</div>`; }
      else if (kind === 'markdown') box.innerHTML = `<div class="fmd md">${md(text.slice(0, 4000))}</div>`;
      else box.innerHTML = `<pre class="ftext">${esc(text.slice(0, 1600))}</pre>`;
    } catch { box.innerHTML = '<div class="fload">Preview unavailable. Use Download.</div>'; }
  }
}
new MutationObserver(() => hydrateFiles($('#feed'))).observe($('#feed'), { childList: true });
const dlgFile = $('#dlg-file');
async function openFile(c) {
  const f = { rel: c.dataset.rel }, wf = c.dataset.wf, kind = c.dataset.kind, name = c.dataset.name, url = fileUrl(f, wf);
  if (kind === 'pdf' && isMobile()) return window.open(url, '_blank', 'noopener');
  $('#fv-title').innerHTML = `${FICON[kind]} ${esc(name)}`; $('#fv-dl').href = fileUrl(f, wf, true); $('#fv-dl').setAttribute('download', name);
  const body = $('#fv-body'); body.className = `fv-body k-${kind}`; body.innerHTML = '<div class="fload">Loading…</div>';
  dlgFile.showModal();
  if (kind === 'image') body.innerHTML = `<img src="${url}" alt="${esc(name)}">`;
  else if (kind === 'html') body.innerHTML = `<iframe sandbox="allow-scripts allow-popups" src="${url}" title="${esc(name)}"></iframe>`;
  else if (kind === 'pdf') body.innerHTML = `<iframe src="${url}" title="${esc(name)}"></iframe>`;
  else if (['table', 'markdown', 'text'].includes(kind)) {
    const text = await (await fetch(url)).text();
    if (kind === 'table') { const rows = parseCSV(text, /\.tsv$/i.test(name) ? '\t' : ','); body.innerHTML = `<div class="ftable full">${tableHTML(rows, 2000, 60)}</div>`; }
    else if (kind === 'markdown') body.innerHTML = `<div class="md fv-md">${md(text)}</div>`;
    else body.innerHTML = `<pre class="ftext full">${esc(text.slice(0, 500000))}</pre>`;
  } else body.innerHTML = `<div class="fv-none"><div class="fbig">${FICON[kind]}</div><p>No preview for this kind of file.</p><a class="btn primary" href="${fileUrl(f, wf, true)}" download="${esc(name)}">⬇ Download</a></div>`;
}
$('#feed').addEventListener('click', (e) => { const o = e.target.closest('[data-fopen]'); if (o) openFile(o.closest('.fcard')); });
$('#fv-close').onclick = () => dlgFile.close();
dlgFile.addEventListener('click', (e) => { if (e.target === dlgFile) dlgFile.close(); });

// ═════════════════════════ agent panel ═════════════════════════
function setTab(t) {
  S.tab = t;
  $$('#agent-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  for (const x of ['overview', 'computer', 'tasks']) $(`#tab-${x}`).hidden = x !== t;
  if (t === 'computer') renderComputer(true);
  if (t === 'tasks') renderTasks();
}
$('#agent-tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

function renderPanel(force) {
  const a = S.agents.get(S.selected); if (!a) return;
  const L = S.limits || {};
  $('#agent-head').innerHTML = `
    <div class="hero" style="--h:${hue(a)}"><div class="av" style="--h:${hue(a)}">${esc(a.icon)}</div>
      <div class="meta"><h3>${esc(a.name)}</h3>
        <div class="sub"><span class="st ${a.status}">${a.archived ? 'retired' : a.status === 'waiting' ? 'needs you' : esc(a.status)}</span>
          <span>${a.kind === 'oneoff' ? 'one-off' : esc(a.kind)}</span><span>${computerLabel(a)}</span></div></div>
      ${overlayPanel() ? '<button class="icon-btn" data-act="close" aria-label="Close">✕</button>' : ''}</div>
    <div class="hero-actions">
      ${overlayPanel() && !a.archived ? '<button class="btn primary sm" data-act="message">💬 Message</button>' : ''}
      ${busy(a) ? '<button class="btn sm" data-act="stop">■ Stop</button>' : ''}
    </div>`;
  if (!$('.hero-actions', $('#agent-head')).children.length) $('.hero-actions', $('#agent-head')).remove();
  const ov = $('#tab-overview');
  if (!force && ov.contains(document.activeElement)) return renderComputer();
  if (isCloud(a)) {
    const jobs = [...S.tasks.values()].filter((t) => t.agent_id === a.id);
    ov.innerHTML = `<div class="hostbox" style="margin-top:0;border-color:#38e0ff44;background:#38e0ff0d"><b>☁ Runs on Anthropic's cloud</b>
      <p>The Chief sends heavy, self-contained jobs here. Each job starts a fresh cloud session (4 CPU, 16 GB, Chrome) through your claude.ai routine, so nothing runs on this machine. Progress, questions and results come straight back to Codaly. Usage counts against your Claude plan.</p></div>
      <div class="kv"><span>jobs</span><b>${jobs.filter((t) => t.status === 'running').length} running · ${jobs.filter((t) => t.status === 'done').length} done</b><span>this hour</span><b>${S.cloud?.firesLastHour ?? 0} / ${S.cloud?.firesPerHour ?? 30}</b><span>routine</span><b>${esc(S.cloud?.routineId || '—')}</b></div>
      <div class="row-actions"><button class="btn sm" data-act="cloud-settings">☁ Cloud settings</button><a class="btn sm" href="https://claude.ai/code/routines" target="_blank" rel="noopener" style="text-decoration:none">Routines on claude.ai ↗</a></div>`;
    return renderComputer();
  }
  const parents = live().filter((x) => x.id !== a.id);
  const mine = [...S.tasks.values()].filter((t) => t.agent_id === a.id);
  const saved = (k) => `<b class="saved" data-saved="${k}">saved ✓</b>`;
  ov.innerHTML = `
    ${isChief(a) ? '' : `<div class="row2 icon-row"><label class="f"><span>Icon</span><input data-field="icon" value="${esc(a.icon)}" maxlength="4" class="icon-in" style="text-align:center;font-size:19px"></label>
      <label class="f"><span>Name ${saved('name')}</span><input data-field="name" value="${esc(a.name)}" maxlength="40"></label></div>
      <label class="f"><span>Role ${saved('role')}</span><input data-field="role" value="${esc(a.role)}" maxlength="200"></label>`}
    <label class="f"><span>${isChief(a) ? 'Standing instructions' : 'Instructions'} ${saved('instructions')}</span><textarea data-field="instructions" rows="4" placeholder="${isChief(a) ? 'e.g. I live in Austin. Keep reports short. Never spend money without asking.' : 'How it should work, tone, boundaries…'}">${esc(a.instructions)}</textarea></label>
    <label class="f"><span>Model</span>${onlyClaude() ? seg('model', MODELS.map(([v, l]) => [v, l]), a.model) : modelPicker('data-field="model"', a.model)}</label>
    <label class="f"><span>Reasoning</span>${effortSelect('data-field="effort"', a.effort, `Use the ${esc(modelName(a.effective_model || a.model))} setting (${effortName(S.settings.effortByModel?.[a.effective_model || a.model] || '')})`)}</label>
    <label class="f"><span>Autonomy</span>${seg('autonomy', [['ask', 'Ask first'], ['trusted', 'Trusted']], a.autonomy)}</label>
    ${isChief(a) ? '' : `<label class="f"><span>Reports to</span><select data-field="parent_id">${parents.map((p) => `<option value="${esc(p.id)}" ${p.id === a.parent_id ? 'selected' : ''}>${esc(p.icon)} ${esc(p.name)}</option>`).join('')}</select></label>`}
    ${connPanelHTML(a)}
    <div class="f"><span>Always allowed</span><div class="tools-allowed">${a.allowed_tools.length ? a.allowed_tools.map((t) => `<span>${esc(t.replace(/^mcp__/, ''))}<button type="button" data-rm="${esc(t)}" title="Revoke">×</button></span>`).join('') : '<em class="note" style="margin:0">Nothing yet. Pick "Always" on an approval to add one.</em>'}</div></div>
    <div class="f"><span>Schedules</span><div id="sched-list"></div>
      ${a.archived ? '' : `<div class="sched-new"><input id="sched-task" placeholder="e.g. Check my inbox and summarize anything urgent" style="background:#04050a;border:1px solid var(--line-2);border-radius:11px;padding:10px 12px;outline:0">
        <div class="sched-when"><select id="sched-kind" style="background:#04050a;border:1px solid var(--line-2);border-radius:11px;padding:9px"><option value="daily">Daily at</option><option value="every">Every (min)</option></select><input id="sched-val" value="08:00" style="background:#04050a;border:1px solid var(--line-2);border-radius:11px;padding:9px"><button type="button" class="btn sm" id="sched-add">Add</button></div></div>`}</div>
    <div class="kv"><span>created by</span><b>${esc(nameOf(a.created_by))}</b><span>tasks</span><b>${mine.filter((t) => t.status === 'done').length} done · ${mine.filter((t) => t.status === 'queued').length} queued</b>
      <span>memory</span><b>${a.session_id ? 'active session' : 'fresh'}</b><span>since</span><b>${ago(a.created_at)}</b></div>
    <div class="row-actions">
      <button class="btn sm" data-act="reset" title="Start a fresh conversation next time">↺ Clear memory</button>
      ${isChief(a) || a.archived ? '' : '<button class="btn danger sm" data-act="retire">Retire</button>'}
    </div>`;
  renderSchedules(); renderComputer();
}
// autosave text fields
let fieldTimers = {};
$('#tab-overview').addEventListener('input', (e) => {
  const f = e.target.closest('[data-field]'); if (!f || f.tagName === 'SELECT') return;
  const id = S.selected, k = f.dataset.field;
  clearTimeout(fieldTimers[k]); fieldTimers[k] = setTimeout(async () => {
    try { await patchAgent(id, { [k]: f.value }); const s = $(`[data-saved="${k}"]`); if (s) { s.classList.add('on'); setTimeout(() => s.classList.remove('on'), 1400); } } catch (err) { toast(err.message, true); }
  }, 700);
});
$('#tab-overview').addEventListener('change', async (e) => {
  const f = e.target.closest('select[data-field]'); if (!f) return;
  try { await patchAgent(S.selected, { [f.dataset.field]: f.value }); toast('Saved'); renderGraph(); setTimeout(() => fit(true), 80); } catch (err) { toast(err.message, true); }
});
$('#agent-panel').addEventListener('click', async (e) => {
  const a = S.agents.get(S.selected); if (!a) return;
  const sb = e.target.closest('#tab-overview .seg button');
  if (sb) {
    const sg = sb.closest('.seg'); $$('button', sg).forEach((x) => x.classList.toggle('on', x === sb));
    try { await patchAgent(a.id, { [sg.dataset.name]: sb.dataset.v }); toast(`${a.name}: ${sg.dataset.name} → ${sb.textContent}`); } catch (err) { toast(err.message, true); }
    return;
  }
  const rm = e.target.closest('[data-rm]');
  if (rm) { await patchAgent(a.id, { allowed_tools: a.allowed_tools.filter((t) => t !== rm.dataset.rm) }); return; }
  const cg = e.target.closest('[data-cgrant]');
  if (cg) { const id = cg.dataset.cgrant; const cur = a.connectors || []; await patchAgent(a.id, { connectors: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] }); return; }
  if (e.target.closest('[data-open-conn]')) { openConn(); return; }
  const un = e.target.closest('[data-unsched]');
  if (un) { try { await api(`/api/schedules/${un.dataset.unsched}`, { method: 'DELETE' }); } catch (err) { toast(err.message, true); } return; }
  if (e.target.closest('#sched-add')) {
    const task = $('#sched-task').value.trim(), kind = $('#sched-kind').value, val = $('#sched-val').value.trim();
    if (!task) return $('#sched-task').focus();
    try { await api('/api/schedules', { method: 'POST', body: { agent_id: a.id, task, ...(kind === 'daily' ? { daily_at: val } : { every_minutes: Number(val) }) } }); $('#sched-task').value = ''; toast('Scheduled'); } catch (err) { toast(err.message, true); }
    return;
  }
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  if (act === 'close') return closePanel();
  if (act === 'cloud-settings') { closePanel(); openSettings(); setTimeout(() => $('#cloud-section')?.scrollIntoView({ behavior: 'smooth' }), 300); return; }
  if (act === 'message') { closePanel(); setView('chat'); setTimeout(() => $('#msg').focus(), 250); return; }
  if (act === 'retire' && !confirm(`Retire ${a.name}? Its queued tasks are cancelled${a.workstation === 'isolated' ? ' and its computer is deleted' : ''}.`)) return;
  try {
    if (act === 'retire') { await api(`/api/agents/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); closePanel(); selectAgent(a.parent_id || chiefId()); }
    else { await api(`/api/agents/${encodeURIComponent(a.id)}/${act}`, { method: 'POST' }); toast(act === 'stop' ? 'Stopped' : 'Memory cleared'); }
  } catch (err) { toast(err.message, true); }
});
$('#tab-overview').addEventListener('change', (e) => { if (e.target.id === 'sched-kind') $('#sched-val').value = e.target.value === 'daily' ? '08:00' : '60'; });
function renderSchedules() {
  const el = $('#sched-list'); if (!el) return;
  const mine = S.schedules.filter((x) => x.agent_id === S.selected);
  el.innerHTML = mine.length ? mine.map((x) => `<div class="sched"><span class="when">⏰ ${esc(x.label)}</span><span class="what">${esc(x.task)}</span><button type="button" data-unsched="${x.id}" title="Remove">×</button></div>`).join('') : '<em class="note" style="margin:0;display:block">None yet. Add one, or ask the Chief ("every morning at 8…").</em>';
}

function renderComputer(force) {
  const a = S.agents.get(S.selected); const host = $('#tab-computer'); if (!a || S.tab !== 'computer') return;
  const key = `${a.id}|${a.workstation}|${a.ws_mode}|${a.ws_status}|${S.viewOnly}|${a.archived}`;
  if (!force && host.dataset.key === key) return; host.dataset.key = key;
  if (isCloud(a)) { host.innerHTML = '<div class="hostbox" style="margin-top:0"><b>☁ No local computer</b><p>Cloud jobs run on Anthropic\'s machines. Open a job\'s session link in the chat to watch it live on claude.ai.</p></div>'; return; }
  const isolated = a.workstation === 'isolated'; const light = a.ws_mode !== 'desktop';
  const label = { running: 'Awake', booting: 'Booting…', sleeping: 'Asleep', none: 'Not created yet' }[a.ws_status] || '';
  let view = '';
  if (isolated && light && a.ws_status === 'running') {
    view = `<div class="monitor"><img data-screen="${esc(a.id)}" data-w="1000" alt="Live view of ${esc(a.name)}'s browser" ${S.screens[a.id] ? `src="${S.screens[a.id]}"` : ''} style="width:100%;height:100%;object-fit:contain;display:block"></div>
      <div class="row-actions" style="margin-top:10px"><button class="btn" data-cmp="desktop">▣ Switch to desktop to take control</button></div>
      <p class="note">Live view of its headless browser. Switch to desktop when you need to log in to a site for it. Logins carry over when you switch back.</p>`;
  } else if (isolated && a.ws_status === 'running') {
    const src = `/ws/${encodeURIComponent(a.id)}/vnc/vnc_lite.html?path=${encodeURIComponent(`ws/${a.id}/vnc/websockify`)}&autoconnect=true&scale=true`;
    view = `<div class="monitor ${S.viewOnly ? '' : 'control'}"><iframe src="${S.viewOnly ? `${src}&view_only=1` : src}" title="${esc(a.name)} screen" allow="clipboard-read; clipboard-write"></iframe></div>
      <div class="row-actions" style="margin-top:10px"><button class="btn ${S.viewOnly ? '' : 'primary'}" data-cmp="control">${S.viewOnly ? '🖱 Take control' : '✋ Hand back'}</button><a class="btn" href="${src}" target="_blank" rel="noopener" style="text-decoration:none">⤢ Full screen</a></div>
      <p class="note">Take control to log in to sites for the agent. Logins stay on its computer. ${S.viewOnly ? '' : '<b style="color:var(--lime)">You have the mouse and keyboard.</b>'}</p>
      <div class="row-actions" style="margin-top:6px"><button class="btn sm" data-cmp="light">◫ Done: back to light (saves memory)</button></div>`;
  } else if (isolated) view = `<div class="monitor off"><div><div class="big">▣</div>${a.ws_status === 'booting' ? 'Booting up…' : 'Asleep. It boots when the agent first uses its browser or desktop.'}</div></div>`;
  host.innerHTML = `
    <label class="f"><span>Where ${esc(a.name)} works</span>${seg('computer', COMPUTERS, computerOf(a))}</label>
    <p class="note" style="margin-top:6px">${{ light: 'Its own isolated computer with a headless browser. About a third of the memory of a desktop.', desktop: 'Its own isolated computer with a full desktop you can watch and take over.', host: 'Works directly on this machine, with your real files.' }[computerOf(a)]}</p>
    ${isolated ? `<div class="kv"><span>status</span><b class="ws-${a.ws_status}">${label}</b><span>system</span><b>Debian · Chromium${light ? ' (headless)' : ' · desktop'} · sudo</b><span>shared</span><b>/shared ↔ ${esc(S.limits.shared || '')}</b></div>
      <div class="row-actions">${a.ws_status === 'running' ? '<button class="btn sm" data-cmp="sleep">☾ Sleep</button>' : '<button class="btn sm" data-cmp="wake">☀ Wake</button>'}<button class="btn danger sm" data-cmp="wipe">Wipe</button></div>${view}`
    : `<div class="hostbox"><b>⌂ Works directly on this machine</b><p>Real files, real programs. Edits and commands need your approval unless the agent is <i>Trusted</i>. It browses with its own headless Chromium. Team folder: <code>${esc(S.limits.shared || '')}</code></p></div>`}
    <p class="note">Computers sleep after ${S.settings.idleMinutes || 10} idle minutes. Files on them persist.</p>`;
  const fr = $('iframe', host);
  fr?.addEventListener('load', () => { try { const st = fr.contentDocument.createElement('style'); st.textContent = '#top_bar{display:none!important}body{background:#04050a!important}#screen{top:0!important}'; fr.contentDocument.head.appendChild(st); } catch {} });
}
$('#tab-computer').addEventListener('click', async (e) => {
  const a = S.agents.get(S.selected);
  const sb = e.target.closest('.seg button');
  if (sb && sb.dataset.v !== computerOf(a)) {
    const v = sb.dataset.v;
    try { await patchAgent(a.id, v === 'host' ? { workstation: 'host' } : { workstation: 'isolated', ws_mode: v }); toast(`${a.name} → ${sb.textContent.trim()}`); } catch (err) { toast(err.message, true); }
    return;
  }
  const act = e.target.closest('[data-cmp]')?.dataset.cmp; if (!act) return;
  if (act === 'desktop' || act === 'light') {
    try { await api(`/api/agents/${encodeURIComponent(a.id)}/computer`, { method: 'POST', body: { action: 'mode', mode: act, wake: true } }); S.viewOnly = act === 'desktop' ? false : S.viewOnly; } catch (err) { toast(err.message, true); }
    return;
  }
  if (act === 'control') { S.viewOnly = !S.viewOnly; return renderComputer(true); }
  if (act === 'wipe' && !confirm(`Wipe ${a.name}'s computer? Everything on it (files, logins) is deleted.`)) return;
  try { await api(`/api/agents/${encodeURIComponent(a.id)}/computer`, { method: 'POST', body: { action: act } }); } catch (err) { toast(err.message, true); }
});

// ═════════════════════════ tasks ═════════════════════════
function taskRows(filter, onlyAgent) {
  const list = [...S.tasks.values()].filter((t) => t.type === 'task' && inWf(S.agents.get(t.agent_id)) && (!onlyAgent || t.agent_id === onlyAgent)).sort((a, b) => b.id - a.id)
    .filter((t) => filter === 'all' || (filter === 'active' ? ['queued', 'running', 'waiting'].includes(t.status) : ['done', 'failed', 'cancelled'].includes(t.status)));
  if (!list.length) return `<div class="empty-note">${filter === 'active' ? 'Nothing running. The team is idle.' : 'No tasks yet.'}</div>`;
  return list.map((t) => {
    const a = S.agents.get(t.agent_id); const open = S.openTasks.has(t.id);
    return `<div class="task" data-id="${t.id}">
      <div class="tt"><span class="st ${t.status}">${t.status}</span><b>#${t.id} ${esc(t.title)}</b></div>
      <div class="route"><span>${esc(nameOf(t.from_id))} → ${esc(a?.icon || '')} ${esc(a?.name || t.agent_id)}</span><span>${ago(t.updated_at)}${['queued', 'running', 'waiting'].includes(t.status) ? ` · <a class="x" data-cancel="${t.id}">cancel</a>` : ''}</span></div>
      ${open ? `<div class="res"><b>Task</b>\n${esc(t.body)}${t.result ? `\n\n<b>Result</b>\n${esc(t.result)}` : ''}</div>` : ''}</div>`;
  }).join('');
}
function renderTasks() {
  $('#task-list-m').innerHTML = taskRows(S.filter.m);
  $('#task-list-d').innerHTML = taskRows(S.filter.d, S.tasksMine ? S.selected : null);
}
document.addEventListener('click', async (e) => {
  const fb = e.target.closest('.filters [data-f]');
  if (fb) { const box = fb.closest('.filters'); S.filter[box.dataset.for] = fb.dataset.f; $$('[data-f]', box).forEach((x) => x.classList.toggle('on', x === fb)); return renderTasks(); }
  const c = e.target.closest('[data-cancel]');
  if (c) { e.stopPropagation(); try { await api(`/api/tasks/${c.dataset.cancel}/cancel`, { method: 'POST' }); } catch (err) { toast(err.message, true); } return; }
  const t = e.target.closest('.task-list .task');
  if (t) { const id = Number(t.dataset.id); S.openTasks.has(id) ? S.openTasks.delete(id) : S.openTasks.add(id); renderTasks(); }
});
$('#tasks-mine').onchange = (e) => { S.tasksMine = e.target.checked; renderTasks(); };
setInterval(renderTasks, 30000);

// ═════════════════════════ approvals ═════════════════════════
function renderApprovals() {
  const host = $('#approvals'); const seen = new Set();
  for (const a of S.approvals.values()) {
    seen.add(a.id); if (host.querySelector(`[data-id="${a.id}"]`)) continue;
    const ag = S.agents.get(a.agent_id); const el = document.createElement('div');
    el.className = 'ap'; el.dataset.id = a.id;
    if (a.kind === 'question') {
      el.innerHTML = `<div class="ap-h"><div class="t">◆ Question</div><div class="who2">${esc(ag?.icon)} ${esc(ag?.name)} asks</div><span class="chev">▾</span></div>
        <div class="ap-b"><div class="q">${esc(a.input.question)}</div>${a.input.secret ? '<input type="password" class="ap-secret" autocomplete="off" placeholder="Hidden. Never saved in the chat"><small class="note">🔒 Sent to the agent once, then forgotten. Not stored in Codaly.</small>' : '<textarea rows="2" placeholder="Your answer…"></textarea>'}
        <div class="acts"><button class="allow" data-d="answer">Answer</button><button class="deny" data-d="deny">Dismiss</button></div></div>`;
    } else {
      const inp = a.input || {}; const detail = inp.command || inp.file_path || inp.url || JSON.stringify(inp, null, 2);
      el.innerHTML = `<div class="ap-h"><div class="t">⚠ Approval needed${wfOf(ag) !== 'main' || S.workflows.length > 1 ? `<span class="wfl">· ${esc(wfById(wfOf(ag))?.name || '')}</span>` : ''}</div><div class="who2">${esc(ag?.icon)} ${esc(ag?.name)} wants to use <b>${esc(a.tool.replace(/^mcp__/, ''))}</b></div><span class="chev">▾</span></div>
        <div class="ap-b"><pre>${esc(String(detail).slice(0, 1500))}</pre>
        <div class="acts"><button class="allow" data-d="allow">Allow</button><button class="always" data-d="always">Always</button><button class="deny" data-d="deny">Deny</button></div></div>`;
    }
    el.addEventListener('click', async (e) => {
      if (e.target.closest('.ap-h')) { el.classList.toggle('open'); return; }
      const b = e.target.closest('button'); if (!b) return;
      const field = $('textarea, .ap-secret', el); const answer = field?.value.trim();
      if (b.dataset.d === 'answer' && !answer) return field.focus();
      el.style.opacity = '.5';
      try { await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision: b.dataset.d, answer } }); } catch (err) { toast(err.message, true); el.style.opacity = 1; }
    });
    host.appendChild(el);
  }
  for (const el of $$('.ap', host)) if (!seen.has(el.dataset.id)) { el.style.transition = 'opacity .25s, transform .25s'; el.style.opacity = 0; el.style.transform = 'scale(.96)'; setTimeout(() => el.remove(), 250); }
}

// on phones the approvals bar sits above the tab bar; shrink the content so nothing is covered
new ResizeObserver(() => { const h = $('#approvals').offsetHeight; document.documentElement.style.setProperty('--aph', isMobile() && h ? `${h + 16}px` : '0px'); }).observe($('#approvals'));

// ═════════════════════════ settings ═════════════════════════
const FMT = { mb: (v) => (v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${v} MB`), n: (v) => `${v}`, pct: (v) => `${v}%`, min: (v) => `${v} min` };
function range(key, label, min, max, stepv, fmt, help) {
  const v = S.settings[key];
  return `<label class="f rng"><span>${label} <b data-out="${key}">${FMT[fmt](v)}</b></span><input type="range" data-set="${key}" data-fmt="${fmt}" min="${min}" max="${max}" step="${stepv}" value="${v}">${help ? `<small>${help}</small>` : ''}</label>`;
}
const ringSVG = (u) => `<svg class="ring" viewBox="0 0 36 36"><circle class="track" cx="18" cy="18" r="15"/><circle class="fill" cx="18" cy="18" r="15" stroke-dasharray="${(94.25 * u).toFixed(2)} 95"/></svg>`;
function statusHTML() {
  const w = S.rateLimit?.unifiedWindows || {}; const c = S.capacity || {};
  const cell = (u, label) => `<div class="sg ${u >= 0.92 ? 'crit' : u >= 0.75 ? 'hot' : ''}">${ringSVG(u)}<b>${Math.round(u * 100)}%</b><small>${label}</small></div>`;
  return `${cell(Math.min(1, w.five_hour?.utilization || 0), '5-hour')}${cell(Math.min(1, w.seven_day?.utilization || 0), 'Week')}
    <div class="sg"><div style="height:54px;display:grid;place-items:center;font:600 24px var(--mono);color:${c.waiting ? 'var(--amber)' : 'var(--mint)'}">${c.waiting ? 'full' : `+${c.room ?? '–'}`}</div><b>${((c.freeMB || 0) / 1024).toFixed(1)} GB</b><small>free · room</small></div>`;
}
function renderSettingsStatus() { const el = $('#status-grid'); if (el) el.innerHTML = statusHTML(); }
function renderSettings() {
  const chief = S.agents.get(chiefId()); const L = S.limits || {};
  const userTpls = S.templates.filter((t) => !t.builtin);
  $('#settings-body').innerHTML = `
    <div class="drawer-top"><div><h2>Settings</h2><p class="note" style="margin-top:2px">Changes save instantly.</p></div><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <section id="system-section" style="border:0;padding-top:0;margin-top:14px">${systemHTML()}</section>
    <section><h3>◔ Status</h3>
      <div class="status-grid" id="status-grid">${statusHTML()}</div>
      <div class="row-actions"><button class="btn ${S.settings.paused ? 'primary' : ''}" data-act="pause">${S.settings.paused ? '▶ Resume team' : '⏸ Pause team'}</button></div>
    </section>
    <section><h3>♛ Chief of Staff <em>${esc(wfById(S.wf)?.name || 'Main')} workflow</em></h3>
      <label class="f"><span>Model</span>${onlyClaude() ? seg('chief-model', MODELS.map(([v, l]) => [v, l]), chief?.model) : modelPicker('data-setting="chief-model"', chief?.model)}</label>
      <label class="f"><span>Reasoning</span>${effortSelect('data-setting="chief-effort"', chief?.effort, `Use the ${esc(modelName(chief?.effective_model || chief?.model || ''))} setting (${effortName(S.settings.effortByModel?.[chief?.effective_model || chief?.model] || '')})`)}</label>
      <label class="f"><span>Autonomy on this machine</span>${seg('chief-autonomy', [['ask', 'Ask first'], ['trusted', 'Trusted']], chief?.autonomy)}</label>
      <label class="f"><span>Standing instructions</span><textarea data-chief="instructions" rows="3" placeholder="e.g. I live in Austin. Keep reports short. Never spend money without asking.">${esc(chief?.instructions || '')}</textarea></label>
    </section>
    <section><h3>✦ Agents the Chief creates</h3>
      <p class="note" style="margin-top:2px">The Chief picks each agent's model and computer for the job. You choose how hard each model thinks. <b>Recommended</b> uses the model's own default; higher levels are slower and use more of your plan.</p>
      <div class="effort-grid">${MODELS.map(([m, l]) => `<label class="f"><span>${l}</span>${effortSelect(`data-setting="effort:${m}"`, S.settings.effortByModel?.[m])}</label>`).join('')}</div>
      <label class="f"><span>When Fable runs out, use</span>${seg('fableFallback', [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']], S.settings.fableFallback)}</label>
      <p class="note">Fable: ${S.models?.fableAvailable ? '<b style="color:var(--mint)">available</b>' : `<b style="color:var(--amber)">used up until ${new Date(S.models?.fableUntil).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</b>. Fable agents use the fallback until then.`}</p>
    </section>
    <section><h3>⚡ Capacity <em>automatic, within these limits</em></h3>
      ${range('reserveMB', 'Always keep free for you', 300, 6000, 100, 'mb', 'No agent or computer starts if it would push free memory below this.')}
      ${range('maxParallel', 'Max agents working at once', 1, 20, 1, 'n')}
      ${range('maxComputers', 'Max computers awake at once', 1, 12, 1, 'n')}
      ${range('computerMemMB', 'Memory per computer', 512, 8192, 256, 'mb', 'Applies to computers started after the change.')}
      ${range('idleMinutes', 'Sleep idle computers after', 1, 120, 1, 'min')}
    </section>
    <section><h3>◷ Plan usage</h3>
      ${range('throttle5h', 'One at a time above (5-hour)', 10, 100, 1, 'pct')}
      ${range('throttleWeek', 'One at a time above (weekly)', 10, 100, 1, 'pct', 'At 100% this never kicks in.')}
    </section>
    <section><h3>🔌 Connectors</h3><p class="note">Let the Chief use your apps: Gmail, Calendar, Slack, Notion, GitHub, Shopify and 1,000+ more. ${connOn().length ? `<b>${connOn().length} on:</b> ${connOn().map((c) => esc(c.name)).join(', ')}.` : 'None on yet.'}</p><button class="btn sm primary" data-open-conn>Open connector library</button></section>
    ${providersHTML()}
    <section id="cloud-section"><h3>☁ Cloud workers <em>optional</em></h3>
      ${S.cloud?.enabled ? `<div class="kv"><span>status</span><b style="color:var(--mint)">Connected${S.cloud.lastTest?.ok === false ? ' · last test failed' : ''}</b><span>routine</span><b>${esc(S.cloud.routineId)}</b><span>token</span><b>${esc(S.cloud.tokenHint)}</b><span>inbox</span><b>${esc(S.cloud.publicUrl)}</b><span>this hour</span><b>${S.cloud.firesLastHour} / ${S.cloud.firesPerHour} jobs</b></div>
        <div class="row-actions"><button class="btn sm" data-act="cloud-wizard">Edit setup</button><button class="btn sm" data-act="cloud-test">Run test</button><button class="btn danger sm" data-act="cloud-off">Disconnect</button></div>`
      : `<p class="note" style="margin-top:2px">Let the Chief send heavy jobs to Anthropic's cloud instead of this machine. Needs a Claude plan with routines (Pro, Max, Ultra, Team or Enterprise) and about 5 minutes of one-time setup.</p>
        <div class="row-actions"><button class="btn primary sm" data-act="cloud-wizard">☁ Set up cloud workers</button></div>`}
    </section>
    <section><h3>❖ Templates</h3>
      ${userTpls.length ? `<div class="tpl-grid">${userTpls.map((t) => `<div class="tpl"><span class="ti">${esc(t.icon)}</span><b>${esc(t.name)}</b><p>${esc(t.description || `${t.agents.length} agents`)}</p><div class="tm-icons">${t.agents.map((x) => esc(x.icon)).join('')}</div><button class="del" data-del-tpl="${esc(t.id)}" title="Delete template">✕</button></div>`).join('')}</div>` : '<p class="note">No saved templates yet. Open a workflow\'s ⋯ menu and choose “Save as template”.</p>'}
    </section>
    <section><h3>⌁ Access & alerts</h3>
      <div class="kv"><span>remote</span><b>${L.remoteUrl ? `<a href="${esc(L.remoteUrl)}" target="_blank" rel="noopener">${esc(L.remoteUrl.replace('https://', ''))}</a>` : 'Tailscale not detected'}</b><span>owner</span><b>${esc(L.owner || '—')}</b><span>shared</span><b>${esc(L.shared || '')}</b></div>
      <div class="row-actions"><button class="btn sm" data-act="notify">🔔 ${'Notification' in window && Notification.permission === 'granted' ? 'Notifications on' : 'Enable notifications'}</button><button class="btn sm" data-act="defaults">Reset limits</button></div>
    </section>`;
}
let setTimer;
$('#settings').addEventListener('change', async (e) => {
  const sel = e.target.closest('select[data-setting]'); if (!sel) return;
  const k = sel.dataset.setting;
  try {
    if (k === 'chief-effort') await patchAgent(chiefId(), { effort: sel.value });
    else if (k === 'chief-model') await patchAgent(chiefId(), { model: sel.value });
    else if (k.startsWith('effort:')) await api('/api/settings', { method: 'POST', body: { effortByModel: { [k.slice(7)]: sel.value } } });
    toast('Saved');
  } catch (err) { toast(err.message, true); }
});
$('#settings').addEventListener('input', (e) => {
  const r = e.target.closest('[data-set]');
  if (r) {
    $(`[data-out="${r.dataset.set}"]`).textContent = FMT[r.dataset.fmt](Number(r.value));
    clearTimeout(setTimer); setTimer = setTimeout(() => api('/api/settings', { method: 'POST', body: { [r.dataset.set]: Number(r.value) } }).then(() => toast('Saved')).catch((err) => toast(err.message, true)), 350);
  }
  const c = e.target.closest('[data-chief]');
  if (c) { clearTimeout(setTimer); setTimer = setTimeout(() => patchAgent(chiefId(), { [c.dataset.chief]: c.value }).then(() => toast('Saved')), 700); }
});
$('#settings').addEventListener('click', async (e) => {
  if (e.target.closest('[data-close]')) return closeSettings();
  const sb = e.target.closest('.seg button');
  if (sb) {
    const sg = sb.closest('.seg'); $$('button', sg).forEach((x) => x.classList.toggle('on', x === sb));
    try {
      if (sg.dataset.name.startsWith('prov-')) { if (sg.dataset.name === 'prov-claudeAuth') { pvCapture(); PV.claudeAuth = sb.dataset.v; renderSettings(); } return; }
      if (sg.dataset.name.startsWith('chief-')) await patchAgent(chiefId(), { [sg.dataset.name.slice(6)]: sb.dataset.v });
      else if (sg.dataset.name === 'defaultComputerChoice') await api('/api/settings', { method: 'POST', body: sb.dataset.v === 'host' ? { defaultComputer: 'host' } : { defaultComputer: 'isolated', defaultComputerMode: sb.dataset.v } });
      else await api('/api/settings', { method: 'POST', body: { [sg.dataset.name]: sb.dataset.v } });
      toast('Saved');
    } catch (err) { toast(err.message, true); }
    return;
  }
  const ca = e.target.closest('[data-act^="cloud-"]')?.dataset.act;
  if (ca === 'cloud-wizard') { closeSettings(); return openWizard(S.cloud?.enabled ? 3 : 0); }
  if (ca === 'cloud-test') { try { const { task } = await api('/api/cloud/test', { method: 'POST', body: {} }); toast(`Test job #${task} sent to the cloud`); } catch (err) { toast(err.message, true); } return; }
  if (ca === 'cloud-off') { if (confirm('Disconnect cloud workers? The ☁ Cloud worker leaves every workflow. Your routine on claude.ai is not changed.')) { await api('/api/cloud/config', { method: 'DELETE' }); toast('Cloud workers disconnected'); } return; }
  const dt = e.target.closest('[data-del-tpl]');
  if (dt) { if (confirm('Delete this template? Workflows made from it are not affected.')) await api(`/api/templates/${dt.dataset.delTpl}`, { method: 'DELETE' }); return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'pause') { await api('/api/settings', { method: 'POST', body: { paused: !S.settings.paused } }); setTimeout(renderSettings, 150); }
  if (act === 'notify' && 'Notification' in window) { await Notification.requestPermission(); renderSettings(); }
  if (act === 'defaults') { await api('/api/settings', { method: 'POST', body: { reset: true } }); toast('Limits reset'); setTimeout(renderSettings, 150); }
});

// ═════════════════════════ AI providers (settings) ═════════════════════════
const PV = { draft: {}, claudeAuth: null, or: null, local: null, lists: { openrouter: null, local: null }, filter: { openrouter: '', local: '' }, status: '' };
// chosen models for a provider: Map(id -> { use, note })
function pvSelected(p) {
  const k = p === 'openrouter' ? 'or' : 'local';
  if (!PV[k]) PV[k] = new Map(((S.providers?.[p]?.models) || []).map((m) => (typeof m === 'string' ? [m, { use: 'any', note: '' }] : [m.id, { use: m.use || 'any', note: m.note || '' }])));
  return PV[k];
}
const pvModels = (p) => [...pvSelected(p)].map(([id, v]) => ({ id, use: v.use, note: v.note }));
function pvList(p) {
  const list = PV.lists[p]; const sel = pvSelected(p);
  const chips = [...sel].map(([id, v]) => `<div class="pv-row" data-pv-model="${p}|${esc(id)}">
      <div class="pv-row-h"><b>${esc(id)}</b><select data-pv-use><option value="any" ${v.use !== 'limited' ? 'selected' : ''}>Use for anything</option><option value="limited" ${v.use === 'limited' ? 'selected' : ''}>Limited</option></select><button type="button" data-pv-rm="${p}|${esc(id)}" aria-label="Remove">×</button></div>
      <input data-pv-note placeholder="${v.use === 'limited' ? 'Limit, e.g. only quick summaries, never code' : 'Optional note for the Chief, e.g. cheap bulk research, best at code'}" value="${esc(v.note)}" maxlength="300"></div>`).join('') || '<em class="note" style="margin:0">No models chosen yet.</em>';
  if (!list) return `<div class="pv-chips">${chips}</div>`;
  const f = PV.filter[p].toLowerCase(); const shown = list.filter((m) => !f || m.id.toLowerCase().includes(f) || String(m.name || '').toLowerCase().includes(f)).slice(0, 80);
  return `<div class="pv-chips">${chips}</div><input class="pv-search" data-pv-filter="${p}" placeholder="Search ${list.length} models…" value="${esc(PV.filter[p])}">
    <div class="pv-list">${shown.map((m) => `<label class="pv-item"><input type="checkbox" data-pv-pick="${p}" value="${esc(m.id)}" ${sel.has(m.id) ? 'checked' : ''}><span><b>${esc(m.id)}</b>${m.size ? ` · ${esc(m.size)}` : ''}${m.context ? ` · ${Math.round(m.context / 1000)}k ctx` : ''}${m.price ? `<small>${esc(m.price)}</small>` : ''}</span></label>`).join('') || '<div class="note">No matches.</div>'}</div>`;
}
// keep what the user typed/ticked (but hasn't saved) when the card redraws
function pvCapture() {
  const v = (id) => $(id)?.value, c = (id) => $(id)?.checked;
  if (!$('#providers-section')) return;
  Object.assign(PV.draft, { orOn: c('#pv-or-on'), orKey: v('#pv-or-key'), anthropicKey: v('#pv-anthropic'), locOn: c('#pv-loc-on'), locUrl: v('#pv-loc-url'), locCtx: v('#pv-loc-ctx'), locToken: v('#pv-loc-token'), locKind: $('.seg[data-name="prov-localkind"] .on')?.dataset.v });
}
function providersHTML() {
  const P = S.providers || {}; const D = PV.draft;
  const or = { ...(P.openrouter || {}), ...(D.orOn !== undefined ? { enabled: D.orOn } : {}) };
  const loc = { ...(P.local || {}), ...(D.locOn !== undefined ? { enabled: D.locOn } : {}), ...(D.locUrl ? { baseUrl: D.locUrl } : {}), ...(D.locCtx ? { contextTokens: D.locCtx } : {}), ...(D.locKind ? { kind: D.locKind } : {}) };
  const auth = PV.claudeAuth || P.claudeAuth || 'login';
  return `<section id="providers-section"><h3>🔌 AI providers</h3>
    <p class="note" style="margin-top:2px">Every agent runs on Claude Code. Choose what powers it. The Chief can pick any model you enable here.</p>
    <div class="prov"><div class="prov-h"><b>Claude</b><span class="pill ok">recommended</span></div>
      <label class="f"><span>Run Claude models with</span>${seg('prov-claudeAuth', [['login', 'My Claude Code login'], ['apikey', 'Anthropic API key']], auth)}</label>
      ${auth === 'apikey' ? `<label class="f"><span>Anthropic API key ${P.anthropicKey ? `<em>saved (${esc(P.anthropicKey)}); leave empty to keep</em>` : ''}</span><input type="password" id="pv-anthropic" placeholder="sk-ant-…" autocomplete="off" value="${esc(D.anthropicKey || '')}"></label>` : ''}
      <p class="note">${auth === 'login' ? 'Uses the Claude plan you\'re signed into in Claude Code.' : 'Billed per use by Anthropic (console.anthropic.com).'}</p>
      <div class="row-actions"><button class="btn sm primary" data-pv="save-claude">Save</button><button class="btn sm" data-pv="test" data-model="haiku">Test</button></div></div>
    <div class="prov"><div class="prov-h"><b>OpenRouter</b><label class="pv-toggle"><input type="checkbox" id="pv-or-on" ${or.enabled ? 'checked' : ''}> On</label></div>
      <label class="f"><span>OpenRouter key ${P.openrouterKey ? `<em>saved (${esc(P.openrouterKey)}); leave empty to keep</em>` : ''}</span><input type="password" id="pv-or-key" placeholder="sk-or-…" autocomplete="off" value="${esc(D.orKey || '')}"></label>
      <div class="f"><span>Models the Chief may use</span>${pvList('openrouter')}</div>
      <div class="row-actions"><button class="btn sm" data-pv="load-openrouter">Choose models</button><button class="btn sm primary" data-pv="save-openrouter">Save</button>${or.models?.length ? `<button class="btn sm" data-pv="test" data-model="or:${esc(or.models[0].id || or.models[0])}">Test</button>` : ''}</div></div>
    <div class="prov"><div class="prov-h"><b>Local models</b><label class="pv-toggle"><input type="checkbox" id="pv-loc-on" ${loc.enabled ? 'checked' : ''}> On</label></div>
      <label class="f"><span>Server</span>${seg('prov-localkind', Object.entries(P.localKinds || {}).map(([k, v]) => [k, v.label]), loc.kind || 'ollama')}</label>
      <div class="row2"><label class="f"><span>Address</span><input id="pv-loc-url" value="${esc(loc.baseUrl || '')}"></label><label class="f"><span>Context size (tokens)</span><input id="pv-loc-ctx" type="number" min="4000" step="1000" value="${esc(loc.contextTokens || 64000)}"></label></div>
      <label class="f"><span>Token <em>optional${P.localToken ? `, saved (${esc(P.localToken)})` : ''}</em></span><input type="password" id="pv-loc-token" autocomplete="off" value="${esc(D.locToken || '')}"></label>
      <div class="f"><span>Models the Chief may use</span>${pvList('local')}</div>
      <p class="note">Agent work needs models with tool use and a large context (64k+).</p>
      <div class="row-actions"><button class="btn sm" data-pv="load-local">Find models</button><button class="btn sm primary" data-pv="save-local">Save</button>${loc.models?.length ? `<button class="btn sm" data-pv="test" data-model="local:${esc(loc.models[0].id || loc.models[0])}">Test</button>` : ''}</div></div>
    <div id="pv-status" class="wz-status ${PV.status.startsWith('✓') ? 'ok' : PV.status.startsWith('✕') ? 'bad' : ''}" ${PV.status ? '' : 'hidden'}>${esc(PV.status)}</div>
  </section>`;
}
const pvSet = (msg) => { PV.status = msg; const el = $('#pv-status'); if (el) { el.hidden = !msg; el.textContent = msg; el.className = `wz-status ${msg.startsWith('✓') ? 'ok' : msg.startsWith('✕') ? 'bad' : ''}`; } };
$('#settings').addEventListener('input', (e) => { const f = e.target.closest('[data-pv-filter]'); if (f) { PV.filter[f.dataset.pvFilter] = f.value; const box = f.closest('.f'); const pos = f.selectionStart; box.innerHTML = `<span>Models the Chief may use</span>${pvList(f.dataset.pvFilter)}`; const nf = $('[data-pv-filter]', box); nf.focus(); nf.setSelectionRange(pos, pos); } });
const pvRedrawChips = (p, box) => { const tmp = document.createElement('div'); tmp.innerHTML = pvList(p); $('.pv-chips', box).replaceWith($('.pv-chips', tmp)); };
$('#settings').addEventListener('change', (e) => {
  const c = e.target.closest('[data-pv-pick]');
  if (c) { const sel = pvSelected(c.dataset.pvPick); c.checked ? sel.set(c.value, sel.get(c.value) || { use: 'any', note: '' }) : sel.delete(c.value); pvRedrawChips(c.dataset.pvPick, c.closest('.f')); return; }
  const u = e.target.closest('[data-pv-use]');
  if (u) { const [p, id] = u.closest('[data-pv-model]').dataset.pvModel.split('|'); pvSelected(p).get(id).use = u.value; pvRedrawChips(p, u.closest('.f')); }
});
$('#settings').addEventListener('input', (e) => { const n = e.target.closest('[data-pv-note]'); if (n) { const [p, id] = n.closest('[data-pv-model]').dataset.pvModel.split('|'); pvSelected(p).get(id).note = n.value; } });
$('#settings').addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-pv-rm]'); if (rm) { const [p, m] = rm.dataset.pvRm.split('|'); pvSelected(p).delete(m); pvCapture(); renderSettings(); return; }
  const b = e.target.closest('[data-pv]'); if (!b) return;
  const act = b.dataset.pv; pvCapture();
  try {
    if (act === 'save-claude') { const key = $('#pv-anthropic')?.value.trim(); S.providers = await api('/api/providers', { method: 'POST', body: { claudeAuth: PV.claudeAuth || S.providers?.claudeAuth, ...(key ? { anthropicKey: key } : {}) } }); S.catalog = (await api('/api/state')).catalog; PV.claudeAuth = null; delete PV.draft.anthropicKey; PV.status = '✓ Claude settings saved.'; renderSettings(); }
    if (act === 'load-openrouter' || act === 'load-local') {
      const p = act.slice(5);
      if (p === 'local') await api('/api/providers', { method: 'POST', body: { local: { kind: $('.seg[data-name="prov-localkind"] .on')?.dataset.v, baseUrl: $('#pv-loc-url').value.trim() } } });
      pvSet('Loading models…'); const { models } = await api(`/api/providers/${p}/models`); PV.lists[p] = models; PV.status = ''; renderSettings();
    }
    if (act === 'save-openrouter') {
      const key = $('#pv-or-key').value.trim();
      S.providers = await api('/api/providers', { method: 'POST', body: { openrouter: { enabled: $('#pv-or-on').checked, models: pvModels('openrouter'), ...(key ? { key } : {}) } } }); S.catalog = (await api('/api/state')).catalog; for (const k of ['orOn', 'orKey']) delete PV.draft[k]; PV.status = '✓ OpenRouter saved.'; renderSettings();
    }
    if (act === 'save-local') {
      const tok = $('#pv-loc-token').value;
      await api('/api/providers', { method: 'POST', body: { local: { enabled: $('#pv-loc-on').checked, kind: $('.seg[data-name="prov-localkind"] .on')?.dataset.v, baseUrl: $('#pv-loc-url').value.trim(), contextTokens: Number($('#pv-loc-ctx').value), models: pvModels('local'), ...(tok ? { token: tok } : {}) } } }); { const st = await api('/api/state'); S.providers = st.providers; S.catalog = st.catalog; } for (const k of ['locOn', 'locUrl', 'locCtx', 'locToken', 'locKind']) delete PV.draft[k]; PV.status = '✓ Local models saved.'; renderSettings();
    }
    if (act === 'test') { pvSet(`Testing ${b.dataset.model}… (one tiny request)`); const r = await api('/api/providers/test', { method: 'POST', body: { model: b.dataset.model } }); pvSet(r.ok ? `✓ ${b.dataset.model} works: replied "${r.reply}" in ${r.seconds}s.` : `✕ ${b.dataset.model}: ${r.error}`); }
  } catch (err) { pvSet(`✕ ${err.message}`); }
});

// ═════════════════════════ new agent dialog ═════════════════════════
const dlg = $('#dlg-new'), fnew = $('#form-new');
$$('.seg', fnew).forEach((s) => s.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $$('button', s).forEach((x) => x.classList.toggle('on', x === b)); }));
function openNewAgent(parent = chiefId()) {
  fnew.reset();
  const defComp = S.settings.defaultComputer === 'host' ? 'host' : S.settings.defaultComputerMode || 'light';
  $('#new-model').outerHTML = modelPicker('name="model" id="new-model"', S.settings.defaultModel || 'sonnet');
  $('#new-cloud-opt').hidden = !S.cloud?.enabled;
  for (const [name, v] of [['computer', defComp], ['kind', 'standing'], ['autonomy', 'ask']]) {
    const sg = $(`.seg[data-name="${name}"]`, fnew); if (sg && v) $$('button', sg).forEach((x) => x.classList.toggle('on', x.dataset.v === v));
  }
  $('#new-parent').innerHTML = treeOrder(live()).map(([a, d]) => `<option value="${esc(a.id)}" ${a.id === parent ? 'selected' : ''}>${'  '.repeat(d)}${esc(a.icon)} ${esc(a.name)}</option>`).join('');
  dlg.showModal(); if (!isMobile()) fnew.elements.name.focus();
}
$('#new-agent').onclick = () => openNewAgent(S.agents.get(S.selected)?.archived ? chiefId() : S.selected);
$('#new-agent-2').onclick = () => openNewAgent(chiefId());
dlg.addEventListener('close', async () => {
  if (dlg.returnValue !== 'ok') return;
  const fd = Object.fromEntries(new FormData(fnew));
  $$('.seg', fnew).forEach((s) => (fd[s.dataset.name] = $('.on', s)?.dataset.v));
  fd.workflow_id = S.wf;
  try { const { agent } = await api('/api/agents', { method: 'POST', body: fd }); toast(`${agent.name} joined the team`); selectAgent(agent.id); }
  catch (err) { toast(err.message, true); }
});

// ═════════════════════════ workflows (tabs) ═════════════════════════
function wfStats(id) {
  const ag = liveAll().filter((a) => wfOf(a) === id);
  return { working: ag.filter(busy).length, needs: [...S.approvals.values()].some((p) => wfOf(S.agents.get(p.agent_id)) === id) };
}
function renderWfTabs() {
  $('#wftabs').innerHTML = S.workflows.map((w) => {
    const st = wfStats(w.id);
    return `<button class="wft ${w.id === S.wf ? 'on' : ''}" data-wf="${esc(w.id)}" style="--h:${w.hue ?? 82}" title="${esc(w.name)}">
      <span class="wi">${esc(w.icon)}</span><span class="wn">${esc(w.name)}</span>
      ${st.working ? `<span class="wc"><span class="spin"></span>${st.working}</span>` : ''}${st.needs ? '<span class="wd" title="Needs you"></span>' : ''}
      <span class="wmenu" data-wf-menu="${esc(w.id)}" title="Workflow options" role="button">⋯</span></button>`;
  }).join('') + '<button class="wft-add" id="wf-add" title="New workflow">＋ New workflow</button>';
  const w = wfById(S.wf);
  if (w) { $('#wf-switch-icon').textContent = w.icon; $('#wf-switch-name').textContent = w.name; }
}
$('#wftabs').addEventListener('click', (e) => {
  if (e.target.closest('#wf-add')) return newWorkflowDialog();
  const m = e.target.closest('[data-wf-menu]'); if (m) { e.stopPropagation(); return wfMenu(m.dataset.wfMenu); }
  const t = e.target.closest('[data-wf]'); if (t) switchWorkflow(t.dataset.wf);
});
$('#wf-switch').onclick = () => wfPicker();
function switchWorkflow(id) {
  if (!wfById(id)) id = 'main';
  if ($('#dlg-wf').open) $('#dlg-wf').close();
  if (id === S.wf) return;
  S.wf = id; store.set('relay.wf', id);
  // fresh canvas for the new workflow (no leave/enter animations across tabs)
  $('#nodes').innerHTML = ''; for (const [, e] of EDGES) { e.path.remove(); e.grad.remove(); e.sparks.forEach((s) => s.remove()); } EDGES.clear(); DISP = {}; renderGraph.ready = false;
  renderWfTabs(); renderGraph(); renderStrip(); renderTeam(); renderTasks(); closePanel();
  requestAnimationFrame(() => fit(false));
  const want = S.selByWf[id]; selectAgent(want && S.agents.get(want) && !S.agents.get(want).archived ? want : chiefId(id));
}
const dlgWf = $('#dlg-wf');
function openWfDialog(kind, html) { $('#dlg-wf-body').innerHTML = html; dlgWf.dataset.kind = kind; if (!dlgWf.open) dlgWf.showModal(); }
dlgWf.addEventListener('click', (e) => { if (e.target === dlgWf || e.target.closest('[data-close]')) dlgWf.close(); });
function wfPicker() {
  openWfDialog('picker', `<div class="dlg-head"><div><h2>Workflows</h2><p>Separate teams, each with its own Chief.</p></div><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    ${S.workflows.map((w) => { const st = wfStats(w.id); return `<button class="tm" data-pick-wf="${esc(w.id)}" style="--h:${w.hue ?? 82};margin-top:8px"><div class="av" style="--h:${w.hue ?? 82}">${esc(w.icon)}</div><div class="meta"><div class="nm">${esc(w.name)}${w.id === S.wf ? ' <span class="model-pill">current</span>' : ''}</div><div class="ac">${liveAll().filter((a) => wfOf(a) === w.id).length} agents${st.working ? ` · <span class="s" style="color:var(--lime)">${st.working} working</span>` : ''}${st.needs ? ' · <span style="color:var(--amber)">needs you</span>' : ''}</div></div>${w.id === S.wf ? `<span class="icon-btn" data-wf-menu="${esc(w.id)}">⋯</span>` : ''}</button>`; }).join('')}
    <div class="dlg-foot"><button class="btn primary" data-new-wf>＋ New workflow</button></div>`);
}
function newWorkflowDialog() {
  const tpls = S.templates;
  openWfDialog('new', `<div class="dlg-head"><div><h2>New workflow</h2><p>A separate team with its own Chief. It can't talk to other workflows unless you add a bridge.</p></div><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <div class="row2 icon-row"><label class="f"><span>Icon</span><input id="nw-icon" maxlength="4" value="✦" style="text-align:center;font-size:19px"></label><label class="f"><span>Name</span><input id="nw-name" maxlength="40" placeholder="e.g. Home projects" autocomplete="off"></label></div>
    <div class="f"><span>Start from</span></div>
    <div class="tpl-grid">${tpls.map((t, i) => `<button class="tpl ${t.id === 'tpl-blank' || (!tpls.some((x) => x.id === 'tpl-blank') && i === 0) ? 'on' : ''}" data-tpl="${esc(t.id)}" data-icon="${esc(t.icon)}" data-name="${esc(t.name)}"><span class="ti">${esc(t.icon)}</span><b>${esc(t.name)}</b><p>${esc(t.description || '')}</p>${t.agents.length ? `<div class="tm-icons">♛${t.agents.map((a) => esc(a.icon)).join('')}</div>` : '<div class="tm-icons">♛</div>'}</button>`).join('')}</div>
    <div class="dlg-foot"><button class="btn ghost-btn" data-close>Cancel</button><button class="btn primary" id="nw-create">Create workflow</button></div>`);
  setTimeout(() => { if (!isMobile()) $('#nw-name')?.focus(); }, 50);
}
function wfMenu(id) {
  const w = wfById(id); if (!w) return;
  const links = S.bridges.filter((b) => b.a === id || b.b === id);
  const others = S.workflows.filter((x) => x.id !== id);
  openWfDialog('menu', `<div class="dlg-head"><div><h2>${esc(w.icon)} ${esc(w.name)}</h2><p>${liveAll().filter((a) => wfOf(a) === id).length} agents in this workflow.</p></div><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <div class="row2 icon-row"><label class="f"><span>Icon</span><input id="wm-icon" maxlength="4" value="${esc(w.icon)}" style="text-align:center;font-size:19px"></label><label class="f"><span>Name</span><input id="wm-name" maxlength="40" value="${esc(w.name)}"></label></div>
    <div class="row-actions"><button class="btn sm" data-wm="rename">Save name</button></div>
    <div class="wf-section"><h3>⇄ Bridges</h3><p class="note" style="margin-top:0">Workflows are isolated. A bridge lets this workflow's Chief hand work to another workflow's Chief.</p>
      ${links.map((b) => { const other = wfById(b.a === id ? b.b : b.a); const dir = b.mode === 'two-way' ? '⇄ two-way' : b.a === id ? '→ sends to' : '← receives from'; return other ? `<div class="bridge-row"><span class="dir">${dir}</span><span>${esc(other.icon)} ${esc(other.name)}</span><button class="icon-btn" data-del-bridge="${b.id}" title="Remove bridge">✕</button></div>` : ''; }).join('') || ''}
      ${others.length ? `<div class="row2" style="margin-top:10px"><label class="f"><span>Bridge to</span><select id="wm-target">${others.map((o) => `<option value="${esc(o.id)}">${esc(o.icon)} ${esc(o.name)}</option>`).join('')}</select></label>
        <label class="f"><span>Direction</span>${seg('wm-dir', [['two-way', '⇄ Both'], ['send', '→ Send'], ['receive', '← Receive']], 'two-way')}</label></div>
        <div class="row-actions"><button class="btn sm" data-wm="bridge">＋ Add bridge</button></div>` : '<p class="note">Create another workflow to bridge to.</p>'}
    </div>
    <div class="wf-section"><h3>❖ Save as template</h3><p class="note" style="margin-top:0">Saves the Chief's settings, standing agents and their schedules. One-off agents aren't included.</p>
      <label class="f"><span>Template name</span><input id="wm-tname" maxlength="40" value="${esc(w.name)}"></label>
      <label class="f"><span>Description <em>optional</em></span><input id="wm-tdesc" maxlength="200" placeholder="What this team is good at"></label>
      <div class="row-actions"><button class="btn sm" data-wm="template">Save template</button></div></div>
    ${id === 'main' ? '' : `<div class="wf-section"><div class="row-actions" style="margin-top:0"><button class="btn danger" data-wm="delete">Delete workflow</button></div><p class="note">Retires all its agents and deletes their computers. Its shared folder is kept.</p></div>`}`);
  $$('.seg', $('#dlg-wf-body')).forEach((s) => s.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $$('button', s).forEach((x) => x.classList.toggle('on', x === b)); }));
  dlgWf.dataset.wf = id;
}
dlgWf.addEventListener('click', async (e) => {
  const body = $('#dlg-wf-body');
  const pick = e.target.closest('[data-pick-wf]');
  const menuBtn = e.target.closest('[data-wf-menu]');
  if (menuBtn) { e.stopPropagation(); return wfMenu(menuBtn.dataset.wfMenu); }
  if (pick) return switchWorkflow(pick.dataset.pickWf);
  if (e.target.closest('[data-new-wf]')) return newWorkflowDialog();
  const tpl = e.target.closest('[data-tpl]');
  if (tpl) { $$('[data-tpl]', body).forEach((x) => x.classList.toggle('on', x === tpl)); if (tpl.dataset.tpl !== 'tpl-blank') { const n = $('#nw-name'); if (!n.value) n.placeholder = tpl.dataset.name; $('#nw-icon').value = tpl.dataset.icon; } return; }
  if (e.target.closest('#nw-create')) {
    const t = $('[data-tpl].on', body)?.dataset.tpl;
    try {
      const { workflow } = await api('/api/workflows', { method: 'POST', body: { name: $('#nw-name').value.trim() || $('[data-tpl].on', body)?.dataset.name || 'New workflow', icon: $('#nw-icon').value.trim(), template_id: t } });
      dlgWf.close(); S.workflows = [...S.workflows.filter((w) => w.id !== workflow.id), workflow];
      setTimeout(() => switchWorkflow(workflow.id), 150); toast(`${workflow.name} created`);
    } catch (err) { toast(err.message, true); }
    return;
  }
  const db = e.target.closest('[data-del-bridge]');
  if (db) { try { await api(`/api/bridges/${db.dataset.delBridge}`, { method: 'DELETE' }); toast('Bridge removed'); } catch (err) { toast(err.message, true); } return; }
  const wm = e.target.closest('[data-wm]')?.dataset.wm; if (!wm) return;
  const id = dlgWf.dataset.wf; const w = wfById(id);
  try {
    if (wm === 'rename') { await api(`/api/workflows/${id}`, { method: 'PATCH', body: { name: $('#wm-name').value.trim() || w.name, icon: $('#wm-icon').value.trim() || w.icon } }); toast('Saved'); }
    if (wm === 'bridge') {
      const target = $('#wm-target').value, dir = $('.seg[data-name="wm-dir"] .on', body).dataset.v;
      await api('/api/bridges', { method: 'POST', body: dir === 'receive' ? { a: target, b: id, mode: 'one-way' } : { a: id, b: target, mode: dir === 'send' ? 'one-way' : 'two-way' } });
      toast('Bridge added');
    }
    if (wm === 'template') { await api(`/api/workflows/${id}/template`, { method: 'POST', body: { name: $('#wm-tname').value.trim(), description: $('#wm-tdesc').value.trim(), icon: w.icon } }); toast('Template saved'); }
    if (wm === 'delete') {
      if (!confirm(`Delete the "${w.name}" workflow? All its agents are retired and their computers deleted.`)) return;
      await api(`/api/workflows/${id}`, { method: 'DELETE' }); dlgWf.close(); toast('Workflow deleted');
    }
  } catch (err) { toast(err.message, true); }
});
$('#add-bridge').onclick = () => wfMenu(S.wf);

// ═════════════════════════ cloud setup wizard ═════════════════════════
const WZ = { step: 0, inbox: null, funnel: null, saving: false, err: '' };
function openWizard(step = 0) { WZ.step = step; WZ.err = ''; WZ.inbox = null; WZ.funnel = null; openWfDialog('cloud', ''); renderWizard(); if (step === 1) checkInbox(); }
const copyBtn = (text, label = 'Copy') => `<button class="btn sm" data-copy="${esc(text)}">${label}</button>`;
function renderWizard() {
  // keep anything the user already typed across redraws
  const keep = Object.fromEntries(['wz-url', 'wz-routine', 'wz-token'].map((id) => [id, $(`#${id}`)?.value]).filter(([, v]) => v !== undefined));
  renderWizardInner();
  for (const [id, v] of Object.entries(keep)) { const el = $(`#${id}`); if (el && v) el.value = v; }
}
function renderWizardInner() {
  const c = S.cloud || {}; const steps = ['About', 'Inbox', 'Routine', 'Connect'];
  const bar = `<div class="wz-steps">${steps.map((s, i) => `<span class="${i === WZ.step ? 'on' : i < WZ.step ? 'done' : ''}">${i < WZ.step ? '✓' : i + 1} ${s}</span>`).join('')}</div>`;
  let body = '';
  if (WZ.step === 0) body = `
    <p class="lead">Let the Chief hand <b>heavy, self-contained jobs</b> to Anthropic's cloud: big research sweeps, scraping, data crunching, builds. Each job gets a fresh cloud machine (4 CPU, 16 GB, Chrome), so nothing runs on this computer, and progress, questions and results come straight back to Codaly.</p>
    <div class="wz-box"><b>This is optional.</b> Codaly works fully without it. Agents normally run on this machine.</div>
    <h4>You'll need</h4>
    <ul class="wz-list">
      <li><b>A Claude plan with routines:</b> Pro, Max, Ultra, Team or Enterprise. Cloud jobs use the same plan usage as everything else; there's no extra charge per machine.</li>
      <li><b>A public inbox address on port 443</b> so results can come back. Codaly can set this up with Tailscale Funnel (next step), if nothing else uses port 443 on your Tailscale address. Only per-job, secret-protected endpoints are exposed; your dashboard stays private.</li>
      <li><b>About 5 minutes,</b> once.</li>
    </ul>
    <h4>Good to know</h4>
    <ul class="wz-list"><li>Up to ${c.firesPerHour || 30} jobs an hour per routine.</li><li>Cloud jobs start fresh every time (no memory), and can't see your files or your team.</li><li>The routines API is new and experimental, so Anthropic may change it.</li></ul>`;
  if (WZ.step === 1) body = `
    <p class="lead">Cloud jobs report back to a small inbox Codaly runs on port ${c.inboxPort || 4790}. It only accepts progress, questions and results for jobs Codaly sent, each protected by its own secret. Everything else gets a 404.</p>
    <label class="f"><span>Public inbox address</span><input id="wz-url" value="${esc(c.publicUrl || c.suggestedUrl || '')}" placeholder="https://your-machine.your-tailnet.ts.net"></label>
    <div class="row-actions"><button class="btn primary sm" data-wz="funnel">Turn on with Tailscale Funnel</button><button class="btn sm" data-wz="check">Check address</button></div>
    ${WZ.funnel?.ok ? `<div class="wz-box">✓ ${WZ.funnel.already ? 'Funnel is already on' : 'Funnel is now on'} for port ${c.funnelPort || 10000}. Only Codaly's inbox is public there.</div>` : ''}
    ${WZ.funnel && !WZ.funnel.ok && WZ.funnel.conflict ? `<div class="wz-box warn">${esc(WZ.funnel.error)}</div>` : ''}
    ${WZ.funnel && !WZ.funnel.ok && !WZ.funnel.conflict ? `<div class="wz-box warn">${WZ.funnel.needsSudo ? 'Codaly needs admin rights for this one command. Run it in a terminal on this machine, then press <b>Check address</b>:' : `Couldn't turn on Funnel: ${esc(WZ.funnel.error)}. You can run it yourself:`}<div class="wz-code"><code>${esc(c.funnelCommand || '')}</code>${copyBtn(c.funnelCommand || '')}</div></div>` : ''}
    <div class="wz-status ${WZ.inbox?.ok ? 'ok' : WZ.inbox ? 'bad' : ''}">${WZ.inbox === 'checking' ? 'Checking…' : WZ.inbox?.ok ? '✓ The inbox answers at this address. The test job in the last step confirms the cloud can reach it.' : WZ.inbox ? `✕ ${esc(WZ.inbox.error)}` : 'Not checked yet.'}</div>
    <p class="note">The address must use the standard HTTPS port (443): Anthropic's cloud can't reach other ports. With Tailscale this uses your machine's main address, so nothing else may be using port 443 there. Not using Tailscale? Any HTTPS tunnel to <code>127.0.0.1:${c.inboxPort || 4790}</code> on port 443 works (for example a Cloudflare Tunnel). Paste its address above.</p>`;
  if (WZ.step === 2) body = `
    <p class="lead">Now create the routine that runs your cloud jobs. This part happens on claude.ai, because only you can create the API token.</p>
    <ol class="wz-steps-list">
      <li>Open <a href="https://claude.ai/code/routines" target="_blank" rel="noopener"><b>claude.ai/code/routines ↗</b></a> and choose <b>New routine</b>. Name it <b>Codaly cloud worker</b>.</li>
      <li>Paste this as its prompt:<div class="wz-code tall"><code>${esc(c.prompt || '')}</code>${copyBtn(c.prompt || '')}</div></li>
      <li><b>Model:</b> pick <b>Sonnet</b>. Cloud workers always use the model you set here, not Codaly's model settings, and a routine has no automatic fallback. If that model's allowance runs out (Fable, for example), cloud jobs fail until you change it.</li>
      <li><b>Trigger:</b> switch it from <b>Schedule</b> to <b>API</b>. A schedule would run daily with no job.</li>
      <li><b>Repository:</b> pick any repo you own. Don't leave it on <b>None</b>: without a repo the routine becomes a plain chat without the tools cloud jobs need. The repo is only a workspace and won't be changed. An empty private repo is ideal.</li>
      <li><b>Cloud environment:</b> use one with <b>network access: Full</b> (so jobs can browse the web and reach your inbox) and <b>no environment variables or secrets</b>. Cloud jobs can read those, so make a fresh one (e.g. "Codaly") rather than reusing one from another project.</li>
      <li><b>Advanced → Connectors: remove them all</b> (tap ✕ on each). Claude can use connectors without asking, and cloud jobs browse the open web, so keep your email and other accounts out of reach.</li>
      <li><b>Advanced → Notifications:</b> optional. Codaly already tells you when jobs finish, so you can turn this off to avoid double pings.</li>
      <li><b>Trigger: API</b>, then <b>Create</b>. The token appears once it's saved. Copy it right away (it's shown once), and copy the routine's address from your browser. (If you already saved it, open it and choose <b>Add another trigger → API</b>.)</li>
    </ol>`;
  if (WZ.step === 3) body = `
    <p class="lead">Paste what you copied, and Codaly will send a tiny test job to make sure everything connects.</p>
    <label class="f"><span>Routine address or ID</span><input id="wz-routine" value="${esc(c.routineId || '')}" placeholder="https://claude.ai/code/routines/trig_…  or  trig_…" autocomplete="off"></label>
    <label class="f"><span>API token ${c.hasToken ? `<em>saved (${esc(c.tokenHint)}), leave empty to keep</em>` : ''}</span><input id="wz-token" type="password" placeholder="sk-ant-oat01-…" autocomplete="off"></label>
    <p class="note">The token is stored only on this machine and is never shown again in the dashboard.</p>
    ${WZ.err ? `<div class="wz-status bad">✕ ${esc(WZ.err)}</div>` : ''}
    ${c.lastTest ? `<div class="wz-status ${c.lastTest.ok ? 'ok' : c.lastTest.ok === false ? 'bad' : ''}">${c.lastTest.ok ? `✓ Connected. The test job came back in ${Math.max(1, Math.round((c.lastTest.done - c.lastTest.at) / 1000))}s.` : c.lastTest.ok === false ? `✕ Test failed: ${esc(c.lastTest.msg || '')}` : '<span class="spin"></span> Test job running in the cloud… (usually under a minute)'}</div>` : ''}`;
  const foot = `<div class="dlg-foot">
    ${WZ.step > 0 ? '<button class="btn ghost-btn" data-wz="back">Back</button>' : '<button class="btn ghost-btn" data-close>Not now</button>'}
    ${WZ.step === 0 ? '<button class="btn primary" data-wz="next">Start setup →</button>' : ''}
    ${WZ.step === 1 ? `<button class="btn primary" data-wz="next" ${WZ.inbox?.ok ? '' : 'disabled'}>Next →</button>` : ''}
    ${WZ.step === 2 ? '<button class="btn primary" data-wz="next">I have the token →</button>' : ''}
    ${WZ.step === 3 ? (c.lastTest?.ok && c.enabled ? '<button class="btn primary" data-close>Done</button>' : `<button class="btn primary" data-wz="save" ${WZ.saving ? 'disabled' : ''}>${WZ.saving ? 'Saving…' : 'Save and test'}</button>`) : ''}</div>`;
  $('#dlg-wf-body').innerHTML = `<div class="dlg-head"><div><h2>☁ Cloud workers</h2><p>Optional · needs Claude Pro, Max, Ultra, Team or Enterprise</p></div><button class="icon-btn" data-close aria-label="Close">✕</button></div>${bar}<div class="wz-body">${body}</div>${foot}`;
}
async function checkInbox() {
  WZ.inbox = 'checking'; renderWizard();
  const url = $('#wz-url')?.value.trim() || S.cloud?.publicUrl;
  try { WZ.inbox = await api('/api/cloud/check', { method: 'POST', body: { publicUrl: url } }); if (WZ.inbox.ok) await api('/api/cloud/config', { method: 'POST', body: { publicUrl: url } }); }
  catch (e) { WZ.inbox = { ok: false, error: e.message }; }
  renderWizard();
}
dlgWf.addEventListener('click', async (e) => {
  if (dlgWf.dataset.kind !== 'cloud') return;
  const cp = e.target.closest('[data-copy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); cp.textContent = 'Copied ✓'; setTimeout(() => (cp.textContent = 'Copy'), 1500); } catch { toast('Copy failed: select the text instead', true); } return; }
  const a = e.target.closest('[data-wz]')?.dataset.wz; if (!a) return;
  if (a === 'next') { WZ.step++; renderWizard(); if (WZ.step === 1) checkInbox(); return; }
  if (a === 'back') { WZ.step--; renderWizard(); return; }
  if (a === 'check') return checkInbox();
  if (a === 'funnel') {
    WZ.funnel = await api('/api/cloud/funnel', { method: 'POST', body: {} }).catch((err) => ({ ok: false, error: err.message }));
    if (WZ.funnel.ok) { const u = $('#wz-url'); if (u && WZ.funnel.publicUrl) u.value = WZ.funnel.publicUrl; if (!WZ.funnel.already) await sleep(1500); }
    return checkInbox();
  }
  if (a === 'save') {
    const routine = $('#wz-routine').value.trim(), token = $('#wz-token').value.trim();
    WZ.err = ''; WZ.saving = true; renderWizard();
    try {
      if (!routine) throw new Error('Paste the routine address or ID.');
      if (!token && !S.cloud?.hasToken) throw new Error('Paste the API token.');
      S.cloud = await api('/api/cloud/config', { method: 'POST', body: { routine, ...(token ? { token } : {}) } });
      await api('/api/cloud/test', { method: 'POST', body: {} });
    } catch (err) { WZ.err = err.message; }
    WZ.saving = false; renderWizard();
  }
});

// ═════════════════════════ connectors ═════════════════════════
const CN = { tab: 'yours', q: '', results: null, next: null, loading: false, error: null, open: null, msg: {} };
const POPULAR = ['Gmail', 'Google Calendar', 'Slack', 'Notion', 'GitHub', 'Linear', 'Shopify', 'Stripe', 'Google Drive', 'Airtable', 'HubSpot', 'Postgres'];
const connAll = () => [...(S.connectors?.account || []), ...(S.connectors?.installed || [])];
const connOn = () => connAll().filter((c) => c.on);
const cAvatar = (name) => { const h = [...String(name)].reduce((x, ch) => (x * 31 + ch.charCodeAt(0)) % 360, 7); return `<span class="cav" style="--h:${h}">${esc(String(name).replace(/^claude\.ai /, '').trim()[0] || '?').toUpperCase()}</span>`; };
const KIND = { remote: 'Online', 'custom-http': 'Online', npm: 'Node.js', pypi: 'Python', oci: 'Docker', custom: 'Command' };
function connPanelHTML(a) {
  const on = connOn(); if (!on.length) return isChief(a) ? `<div class="f"><span>Connectors</span><p class="note" style="margin:0">None on. <button type="button" class="linkish" data-open-conn>Open the connector library</button> to let the Chief use Gmail, Slack, Notion…</p></div>` : '';
  if (isChief(a)) return `<div class="f"><span>Connectors</span><div class="cgrants">${on.map((c) => `<span class="cg on">${cAvatar(c.name)}${esc(c.name)}</span>`).join('')}<button type="button" class="cg add" data-open-conn>Manage</button></div><small class="note">The Chief can use every connector that's on, and gives them to agents that need them.</small></div>`;
  const mine = a.connectors || [];
  return `<div class="f"><span>Connectors</span><div class="cgrants">${on.map((c) => `<button type="button" class="cg ${mine.includes(c.id) ? 'on' : ''}" data-cgrant="${esc(c.id)}" aria-pressed="${mine.includes(c.id)}">${cAvatar(c.name)}${esc(c.name)}</button>`).join('')}</div><small class="note">Tap to give or take away. Off by default; the Chief grants what each job needs.</small></div>`;
}
function openConn(tab) {
  if (tab) CN.tab = tab;
  renderConn(); if (!$('#dlg-conn').open) $('#dlg-conn').showModal();
  if (!S.connectors?.accountScanned) api('/api/connectors?scan=1').then((v) => { S.connectors = v; renderConn(); }).catch(() => {});
}
function askSel(c) { return `<select class="cn-ask" data-cask="${esc(c.id)}" ${c.on ? '' : 'disabled'}><option value="1" ${c.ask ? 'selected' : ''}>Ask me first</option><option value="0" ${c.ask ? '' : 'selected'}>Allow without asking</option></select>`; }
function connRow(c, extra = '') {
  return `<div class="cn-row ${c.on ? 'on' : ''}" data-cid="${esc(c.id)}">${cAvatar(c.name)}
    <div class="cn-main"><b>${esc(c.name)}</b><small>${c.source === 'account' ? (c.status === 'connected' ? 'Claude account · connected' : c.status === 'needs-auth' ? 'Claude account · needs sign-in at claude.ai' : 'Claude account · not working') : c.source === 'claude-code' ? 'Your Claude Code server' : `${esc(KIND[c.kind] || c.kind)}${c.publisher ? ' · ' + esc(c.publisher) : ''}`}</small>${extra}</div>
    <div class="cn-ctl">${askSel(c)}<label class="switch" title="${c.on ? 'On for the Chief' : 'Off'}"><input type="checkbox" data-con="${esc(c.id)}" ${c.on ? 'checked' : ''}><span></span></label></div></div>`;
}
function libCard(x) {
  const open = CN.open === x.name; const inst = (S.connectors?.installed || []).some((i) => i.registryName === x.name);
  return `<div class="cn-card ${open ? 'open' : ''}" data-lib="${esc(x.name)}">${cAvatar(x.title)}
    <div class="cn-main"><b>${esc(x.title)}</b><small>${esc(x.publisher)} · ${esc(KIND[x.kind] || x.kind)}${x.needsKey ? ' · needs a key' : x.oauthLikely ? ' · may need sign-in' : ''}</small><p>${esc(x.description).slice(0, 220)}</p>
    ${open ? `<div class="cn-form">${x.fields.length ? x.fields.map((f) => `<label class="f"><span>${esc(f.label)}${f.required ? '' : ' (optional)'}</span><input data-fk="${esc(f.key)}" type="${f.secret ? 'password' : 'text'}" autocomplete="off" placeholder="${esc(f.description || '').slice(0, 90)}" value="${esc(f.default || '')}"></label>`).join('') : '<p class="note">No keys needed.</p>'}
      ${x.runtime ? `<p class="note">Runs on this computer with ${esc(x.runtime)}.</p>` : ''}${x.oauthLikely ? '<p class="note">⚠ This one may need a sign-in that Codaly can\'t do yet. If it fails, look for it in claude.ai → Settings → Connectors instead.</p>' : ''}
      ${x.repo ? `<p class="note"><a href="${esc(x.repo)}" target="_blank" rel="noopener">Source & docs ↗</a></p>` : ''}
      <div class="row-actions"><button class="btn sm" data-lclose>Cancel</button><button class="btn sm primary" data-ladd="${esc(x.name)}">Add & test</button></div>${CN.msg[x.name] ? `<div class="cn-msg">${CN.msg[x.name]}</div>` : ''}</div>` : ''}</div>
    ${open ? '' : `<button class="btn sm ${inst ? '' : 'primary'}" data-lopen="${esc(x.name)}">${inst ? 'Add again' : 'Add'}</button>`}</div>`;
}
function renderConn() {
  const st = S.connectors || { account: [], installed: [] }; const body = $('#conn-body');
  const keepQ = $('#cn-q') && document.activeElement === $('#cn-q');
  const yours = `
    <div class="cn-group"><div class="cn-gh"><b>From your Claude account</b><button class="linkish" data-cscan>${st.accountLoading ? 'Checking…' : 'Refresh'}</button></div>
      ${st.account.length ? st.account.map((c) => connRow(c)).join('') : `<p class="note">${st.accountScanned ? 'None found.' : 'Checking your Claude account…'}</p>`}
      <p class="note">Sign-in apps (Gmail, Calendar, Drive, Slack, Notion…) are easiest here: connect them at <a href="https://claude.ai/settings/connectors" target="_blank" rel="noopener">claude.ai → Settings → Connectors</a>, then tap Refresh.</p></div>
    <div class="cn-group"><div class="cn-gh"><b>Added from the library</b></div>
      ${st.installed.length ? st.installed.map((c) => connRow(c, `<div class="cn-tools"><button class="linkish" data-ctest="${esc(c.id)}">Test</button> · <button class="linkish" data-cdel="${esc(c.id)}">Remove</button>${c.repo ? ` · <a href="${esc(c.repo)}" target="_blank" rel="noopener">Docs</a>` : ''}${CN.msg[c.id] ? `<div class="cn-msg">${CN.msg[c.id]}</div>` : ''}</div>`)).join('') : '<p class="note">Nothing yet. Search the library above.</p>'}</div>
    <details class="cn-group cn-custom"><summary><b>Add your own</b> <small>(a command or URL)</small></summary>
      <label class="f"><span>Name</span><input id="cc-name" placeholder="e.g. My CRM"></label>
      <label class="f"><span>Command or URL</span><input id="cc-target" placeholder="npx -y @acme/mcp-server   or   https://mcp.acme.com/mcp"></label>
      <label class="f"><span>Keys (one per line, NAME=value). Sent as environment variables, or as headers for a URL</span><textarea id="cc-env" rows="2" placeholder="ACME_API_KEY=…"></textarea></label>
      <div class="row-actions"><button class="btn sm primary" data-cadd>Add & test</button></div>${CN.msg.custom ? `<div class="cn-msg">${CN.msg.custom}</div>` : ''}</details>`;
  const lib = `${!CN.q ? `<div class="cn-pop">${POPULAR.map((p) => `<button class="chip-btn" data-cq="${esc(p)}">${esc(p)}</button>`).join('')}</div>` : ''}
    ${CN.loading && !CN.results ? '<p class="note">Searching…</p>' : CN.error ? `<p class="note err">${esc(CN.error)}</p>` : CN.results ? (CN.results.length ? CN.results.map(libCard).join('') + (CN.next ? '<div class="row-actions"><button class="btn sm" data-cmore>More results</button></div>' : '') : '<p class="note">No connectors found. Try another word.</p>') : '<p class="note">Search the official MCP Registry: every public connector, with new ones added daily.</p>'}`;
  body.innerHTML = `<div class="dlg-head"><div><h2>Connectors</h2><p>Apps the Chief can use. Anything that sends, buys or deletes asks you first unless you allow it.</p></div><button class="icon-btn" data-cclose aria-label="Close">✕</button></div>
    <input id="cn-q" class="cn-q" type="search" placeholder="Search 1,000+ connectors: Gmail, Slack, Shopify…" value="${esc(CN.q)}" autocomplete="off">
    <div class="seg cn-tabs"><button class="${CN.tab === 'yours' ? 'on' : ''}" data-ctab="yours">Yours${connOn().length ? ` · ${connOn().length} on` : ''}</button><button class="${CN.tab === 'library' ? 'on' : ''}" data-ctab="library">Library</button></div>
    <div class="cn-body">${CN.tab === 'yours' ? yours : lib}</div>`;
  if (keepQ) { const q = $('#cn-q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}
let cnTimer;
async function cnSearch(more) {
  CN.loading = true; CN.error = null; if (!more) { CN.results = null; CN.next = null; } renderConn();
  try { const r = await api(`/api/connectors/search?q=${encodeURIComponent(CN.q)}${more && CN.next ? `&cursor=${encodeURIComponent(CN.next)}` : ''}`); CN.results = [...(more ? CN.results || [] : []), ...r.items]; CN.next = r.next; }
  catch (e) { CN.error = e.message; }
  CN.loading = false; renderConn();
}
const testMsg = (t) => t.ok ? `✓ Working${t.tools?.length ? `: ${t.tools.length} tools (${esc(t.tools.slice(0, 6).join(', '))}${t.tools.length > 6 ? '…' : ''})` : ''}${t.note ? ` ${esc(t.note)}` : ''}` : `✕ ${esc(t.error || 'Not working')}${t.needsAuth ? ' Check the key, or use claude.ai connectors for sign-in apps.' : ''}`;
$('#dlg-conn').addEventListener('input', (e) => {
  if (e.target.id !== 'cn-q') return; CN.q = e.target.value.trim(); CN.tab = 'library'; clearTimeout(cnTimer); cnTimer = setTimeout(() => cnSearch(), 350);
});
$('#dlg-conn').addEventListener('change', async (e) => {
  const on = e.target.dataset.con; if (on !== undefined) { try { S.connectors = await api(`/api/connectors/${encodeURIComponent(on)}`, { method: 'POST', body: { on: e.target.checked } }); renderConn(); toast(e.target.checked ? 'On for the Chief' : 'Turned off'); } catch (err) { toast(err.message, true); } return; }
  const ask = e.target.dataset.cask; if (ask !== undefined) { try { S.connectors = await api(`/api/connectors/${encodeURIComponent(ask)}`, { method: 'POST', body: { ask: e.target.value === '1' } }); renderConn(); } catch (err) { toast(err.message, true); } }
});
$('#dlg-conn').addEventListener('click', async (e) => {
  const t = (s) => e.target.closest(s);
  if (t('[data-cclose]')) return $('#dlg-conn').close();
  if (t('[data-ctab]')) { CN.tab = t('[data-ctab]').dataset.ctab; renderConn(); if (CN.tab === 'library' && !CN.results) cnSearch(); return; }
  if (t('[data-cq]')) { CN.q = t('[data-cq]').dataset.cq; CN.tab = 'library'; cnSearch(); return; }
  if (t('[data-cmore]')) return cnSearch(true);
  if (t('[data-cscan]')) { S.connectors = { ...(S.connectors || {}), accountLoading: true }; renderConn(); S.connectors = await api('/api/connectors?scan=1'); renderConn(); return; }
  if (t('[data-lopen]')) { CN.open = t('[data-lopen]').dataset.lopen; renderConn(); setTimeout(() => $(`.cn-card.open input`)?.focus(), 50); return; }
  if (t('[data-lclose]')) { CN.open = null; renderConn(); return; }
  if (t('[data-ladd]')) {
    const name = t('[data-ladd]').dataset.ladd; const x = CN.results.find((r) => r.name === name); const card = t('.cn-card');
    const values = Object.fromEntries($$('[data-fk]', card).map((i) => [i.dataset.fk, i.value]));
    t('[data-ladd]').textContent = 'Adding & testing…'; t('[data-ladd]').disabled = true;
    try { const r = await api('/api/connectors', { method: 'POST', body: { server: x, values } }); CN.msg[r.id] = testMsg(r.test); CN.open = null; CN.tab = 'yours'; toast(`${x.title} added and on for the Chief`); }
    catch (err) { CN.msg[name] = `✕ ${esc(err.message)}`; }
    renderConn(); return;
  }
  if (t('[data-ctest]')) { const id = t('[data-ctest]').dataset.ctest; CN.msg[id] = 'Testing…'; renderConn(); try { CN.msg[id] = testMsg(await api(`/api/connectors/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} })); } catch (err) { CN.msg[id] = `✕ ${esc(err.message)}`; } renderConn(); return; }
  if (t('[data-cdel]')) { const id = t('[data-cdel]').dataset.cdel; if (!confirm('Remove this connector? Its saved keys are deleted too.')) return; await api(`/api/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }); return; }
  if (t('[data-cadd]')) {
    const custom = { name: $('#cc-name').value.trim(), target: $('#cc-target').value.trim(), env: $('#cc-env').value };
    CN.msg.custom = 'Adding & testing…'; renderConn();
    try { const r = await api('/api/connectors', { method: 'POST', body: { custom } }); CN.msg.custom = ''; CN.msg[r.id] = testMsg(r.test); toast(`${custom.name} added`); }
    catch (err) { CN.msg.custom = `✕ ${esc(err.message)}`; }
    renderConn();
  }
});
$('#open-connectors').addEventListener('click', () => openConn());
$('#settings').addEventListener('click', (e) => { if (e.target.closest('[data-open-conn]')) openConn(); });

// ═════════════════════════ attachments: pick, drag & drop, paste ═════════════════════════
const ATT = []; // {id, name, size, kind, uploading, rel, url, error}
const curWf = () => wfOf(S.agents.get(S.selected)) || 'main';
function userFiles(d) {
  return `<div class="ufiles">${d.files.map((f) => `<div class="fcard ufile k-${f.kind}" data-wf="${esc(d.wf)}" data-rel="${esc(f.rel)}" data-kind="${f.kind}" data-name="${esc(f.name)}" data-fopen>
    ${f.kind === 'image' ? `<img loading="lazy" src="${fileUrl(f, d.wf)}" alt="${esc(f.name)}">` : `<span class="ficon">${FICON[f.kind] || '📄'}</span><span class="uname">${esc(f.name)}<small>${fsize(f.size)}</small></span>`}</div>`).join('')}</div>`;
}
function renderTray() {
  const t = $('#attach-tray'); t.hidden = !ATT.length;
  t.innerHTML = ATT.map((f) => `<div class="chipf${f.error ? ' err' : ''}${f.uploading ? ' up' : ''}" data-id="${f.id}">
    ${f.url && f.kind === 'image' ? `<img src="${f.url}" alt="">` : `<span class="ficon">${FICON[f.kind] || '📄'}</span>`}
    <span class="cn">${esc(f.name)}<small>${f.error ? esc(f.error) : f.uploading ? 'uploading…' : fsize(f.size)}</small></span>
    <button type="button" class="cx" data-rm="${f.id}" aria-label="Remove ${esc(f.name)}">✕</button></div>`).join('');
}
const kindOf = (name) => /\.(png|jpe?g|gif|webp|svg|avif|heic)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(csv|tsv)$/i.test(name) ? 'table' : /\.(md|markdown)$/i.test(name) ? 'markdown' : /\.html?$/i.test(name) ? 'html' : /\.(txt|log|json|ya?ml|xml|js|ts|py|sh|css|sql)$/i.test(name) ? 'text' : 'file';
async function addFiles(list) {
  for (const file of [...list].slice(0, 20 - ATT.length)) {
    const f = { id: Math.random().toString(36).slice(2), name: file.name || `pasted-${Date.now()}.png`, size: file.size, kind: kindOf(file.name || '.png'), uploading: true };
    if (f.kind === 'image') try { f.url = URL.createObjectURL(file); } catch {}
    if (file.size > 50 * 1048576) { f.uploading = false; f.error = 'too large (max 50 MB)'; ATT.push(f); renderTray(); continue; }
    ATT.push(f); renderTray();
    try {
      const r = await fetch(`/api/uploads?wf=${encodeURIComponent(curWf())}&name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'x-relay': '1', 'content-type': 'application/octet-stream' }, body: file });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText);
      Object.assign(f, { rel: j.rel, size: j.size, uploading: false });
    } catch (err) { Object.assign(f, { uploading: false, error: err.message }); }
    renderTray();
  }
}
$('#attach-btn').addEventListener('click', () => $('#attach-input').click());
$('#attach-input').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
$('#attach-tray').addEventListener('click', (e) => { const id = e.target.closest('[data-rm]')?.dataset.rm; if (!id) return; const i = ATT.findIndex((f) => f.id === id); if (i >= 0) { ATT.splice(i, 1); renderTray(); } });
msg.addEventListener('paste', (e) => { const files = [...(e.clipboardData?.files || [])]; if (files.length) { e.preventDefault(); addFiles(files); } });
{ // drag & drop anywhere on the chat panel
  const zone = $('#composer').closest('section') || document.body; let depth = 0;
  const has = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  zone.addEventListener('dragenter', (e) => { if (!has(e)) return; e.preventDefault(); depth++; zone.classList.add('dropping'); });
  zone.addEventListener('dragover', (e) => { if (has(e)) e.preventDefault(); });
  zone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; zone.classList.remove('dropping'); } });
  zone.addEventListener('drop', (e) => { if (!has(e)) return; e.preventDefault(); depth = 0; zone.classList.remove('dropping'); addFiles(e.dataTransfer.files); msg.focus(); });
}
// placeholder tells you a message will reach a busy agent right away
function composerHint() {
  const a = S.agents.get(S.selected); if (!a) return;
  msg.placeholder = a.status === 'working' ? `Add to what ${a.kind === 'chief' ? 'the Chief' : a.name} is doing…` : a.kind === 'chief' ? 'Tell the Chief what you need…' : `Message ${a.name}…`;
}
setInterval(composerHint, 1000);

// ═════════════════════════ first-run setup & this computer ═════════════════════════
const SYS = { v: null, build: {} };
const INSTALL_CLAUDE = 'curl -fsSL https://claude.ai/install.sh | bash';
async function loadSystem(fresh) {
  try { SYS.v = await api(`/api/system${fresh ? '?fresh=1' : ''}`); } catch { return; }
  try { if (window.relayDesktop?.getOpenAtLogin) SYS.login = await window.relayDesktop.getOpenAtLogin(); } catch {}
  renderSystemSection();
  const c = SYS.v.claude;
  if (!c.installed || !c.loggedIn) openSetup(); else if ($('#dlg-setup').open) { $('#dlg-setup').close(); toast('Claude Code is ready. Welcome to Codaly!'); offerLogin(); }
}
const tick = (ok, optional) => `<span class="sys-dot ${ok ? 'ok' : optional ? 'opt' : 'bad'}">${ok ? '✓' : optional ? '○' : '✕'}</span>`;
const codeLine = (cmd) => `<div class="wz-code"><code>${esc(cmd)}</code><button class="btn sm" data-copy="${esc(cmd)}">Copy</button></div>`;
function systemHTML() {
  const v = SYS.v; if (!v) return '<h3>🧰 This computer</h3><p class="note">Checking…</p>';
  const b = { ...v.image, ...SYS.build };
  return `<h3>🧰 This computer <em>Codaly ${esc(v.version)}${v.desktop ? ' · app' : ''}</em></h3>
    <div class="sys-list">
      <div class="sys-row">${tick(v.claude.installed && v.claude.loggedIn)}<div><b>Claude Code</b><small>${v.claude.installed ? `${esc(v.claude.version || '')} · ${v.claude.loggedIn ? `signed in (${esc(v.claude.method || '')})` : 'not signed in'}` : 'not installed (required)'}</small></div></div>
      <div class="sys-row">${tick(v.docker.running, true)}<div><b>Docker</b><small>${v.docker.running ? `running ${esc(v.docker.version || '')}` : v.docker.installed ? 'installed but not running. Start Docker Desktop, or run <code>colima start</code>' : 'optional: needed for agent computers (light/desktop)'}</small></div>${!v.docker.installed && !oldMac(v) ? '<a class="btn sm" href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noopener">Get Docker</a>' : ''}</div>
      ${!v.docker.running && v.platform === 'darwin' ? `<div class="sys-help">${oldMac(v) ? `<b>Docker Desktop needs macOS 14 or newer.</b> On this Mac use <b>Colima</b> (free, lightweight). In Terminal:` : 'No Docker Desktop? <b>Colima</b> is a free, lighter alternative. In Terminal:'}${codeLine(COLIMA)}<small class="note">Needs <a href="https://brew.sh" target="_blank" rel="noopener">Homebrew</a>. Then click Check again.</small></div>` : ''}
      ${v.dockerCredsIssue ? `<div class="sys-help warn">⚠ <b>Leftover Docker Desktop setting.</b> <code>~/.docker/config.json</code> has <code>"credsStore": "desktop"</code> but Docker Desktop isn't installed, so downloads will fail. Remove that line (or the file).</div>` : ''}
      <div class="sys-row">${tick(b.present, true)}<div><b>Agent computer image</b><small>${b.building ? 'building… (about 5–10 minutes, 2.3 GB)' : b.present ? 'ready' : b.error ? `build failed: ${esc(b.error)}` : v.docker.running ? 'not built yet' : 'needs Docker'}</small></div>${!b.present && v.docker.running && !b.building ? '<button class="btn sm primary" data-sys="build">Build</button>' : ''}</div>
      ${b.building && b.log?.length ? `<pre class="sys-log">${esc(b.log.join('\n'))}</pre>` : ''}
      <div class="sys-row">${tick(v.tailscale.installed, true)}<div><b>Tailscale</b><small>${v.tailscale.installed ? 'installed: use Codaly from your phone' : 'optional: lets you use Codaly from your phone'}</small></div>${!v.tailscale.installed ? '<a class="btn sm" href="https://tailscale.com/download" target="_blank" rel="noopener">Get Tailscale</a>' : ''}</div>
    </div>
    ${v.desktop && window.relayDesktop?.setOpenAtLogin ? `<label class="sys-login"><input type="checkbox" id="sys-login" ${SYS.login ? 'checked' : ''}> <span><b>Open Codaly at login</b><small>Brings your team back after a restart (scheduled tasks need Codaly running).</small></span></label>` : ''}
    <div class="row-actions"><button class="btn sm" data-sys="recheck">Check again</button></div>`;
}
const COLIMA = 'brew install colima docker && colima start --cpu 2 --memory 4 && brew services start colima';
const oldMac = (v) => v.platform === 'darwin' && v.macMajor && v.macMajor < 14;
function offerLogin() {
  if (!window.relayDesktop?.setOpenAtLogin || SYS.login) return;
  try { if (localStorage.getItem('relay.loginAsked')) return; localStorage.setItem('relay.loginAsked', '1'); } catch {}
  setTimeout(async () => { if (confirm('Open Codaly automatically when you log in?\n\nKeeps your team and scheduled tasks running after a restart. You can change this in Settings → This computer.')) { SYS.login = await window.relayDesktop.setOpenAtLogin(true); renderSystemSection(); } }, 800);
}
function renderSystemSection() { const el = $('#system-section'); if (el && !el.contains(document.activeElement)) el.innerHTML = systemHTML(); }
function openSetup() {
  const v = SYS.v; const c = v.claude;
  $('#setup-body').innerHTML = `<div class="dlg-head"><div><h2>Welcome to Codaly</h2><p>Codaly runs a team of AI agents on <b>your own Claude Code</b>. One thing to set up first:</p></div></div>
    <ol class="wz-steps-list">
      ${!c.installed ? `<li><b>Install Claude Code.</b> Open Terminal and run:${codeLine(INSTALL_CLAUDE)}<small class="note">Or see <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noopener">the official setup guide</a>.</small></li>` : '<li class="done">Claude Code is installed ✓</li>'}
      <li><b>Sign in.</b> In Terminal run <code>claude</code> and follow the sign-in steps (your Claude plan), or set Codaly to use an API key, OpenRouter or local models in Settings → AI providers.</li>
    </ol>
    <div class="wz-box">Codaly drives your own Claude Code. Your usage counts toward your plan, and your plan's terms apply.</div>
    <div class="dlg-foot"><button class="btn ghost-btn" data-setup="later">Set up providers instead</button><button class="btn primary" data-setup="check">Check again</button></div>`;
  if (!$('#dlg-setup').open) $('#dlg-setup').showModal();
}
$('#dlg-setup').addEventListener('click', async (e) => {
  const cp = e.target.closest('[data-copy]'); if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); cp.textContent = 'Copied ✓'; } catch {} return; }
  const a = e.target.closest('[data-setup]')?.dataset.setup; if (!a) return;
  if (a === 'check') { e.target.textContent = 'Checking…'; await loadSystem(true); if ($('#dlg-setup').open) e.target.textContent = 'Check again'; }
  if (a === 'later') { $('#dlg-setup').close(); openSettings(); setTimeout(() => $('#providers-section')?.scrollIntoView({ behavior: 'smooth' }), 300); }
});
$('#dlg-setup').addEventListener('cancel', (e) => { if (!SYS.v?.claude?.installed) e.preventDefault(); });
$('#settings').addEventListener('click', async (e) => {
  const a = e.target.closest('[data-sys]')?.dataset.sys; if (!a) return;
  if (a === 'recheck') { SYS.v = null; renderSystemSection(); await loadSystem(true); }
  if (a === 'build') { SYS.build = { building: true, log: [] }; renderSystemSection(); await api('/api/system/build-image', { method: 'POST', body: {} }); }
});
$('#settings').addEventListener('change', async (e) => { if (e.target.id === 'sys-login') { SYS.login = await window.relayDesktop.setOpenAtLogin(e.target.checked); toast(SYS.login ? 'Codaly will open at login' : 'Codaly won\'t open at login'); } });
$('#settings').addEventListener('click', async (e) => { const cp = e.target.closest('#system-section [data-copy]'); if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); cp.textContent = 'Copied ✓'; } catch {} } });

// desktop app: update notice (sent by the app when GitHub has a newer release)
window.addEventListener('relay-update', (e) => {
  const u = e.detail || {}; const bar = $('#update-bar');
  bar.innerHTML = `<span>⬆ Codaly ${esc(u.version)} is available.</span><a class="btn sm primary" href="${esc(u.url)}" target="_blank" rel="noopener">Download</a><span class="note" style="margin:0">Then drag the new Codaly into Applications to replace this one.</span><button class="icon-btn" aria-label="Dismiss">✕</button>`;
  bar.hidden = false; $('button', bar).onclick = () => (bar.hidden = true);
});

// ═════════════════════════ boot ═════════════════════════
if (window.relayDesktop?.platform === 'darwin') document.body.classList.add('mac-app'); // room for the window buttons; top bar drags the window
setView(isMobile() ? store.get('relay.view', 'chat') : 'chat');
$('#tabbar').addEventListener('click', () => store.set('relay.view', S.view));
load().then(() => { connect(); loadSystem(false); }).catch((e) => toast('Could not reach Codaly: ' + e.message, true));
