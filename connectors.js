// Connectors: MCP servers that give agents access to apps (Gmail, Slack, Notion, GitHub…).
//
// Three sources:
//   account: connectors on the user's Claude account (claude.ai → Settings → Connectors) and their own Claude Code MCP
//            servers. Claude Code loads these for every run, so Codaly switches them OFF per agent unless granted.
//   library: servers from the official MCP Registry (registry.modelcontextprotocol.io), installed with the user's keys.
//   custom:  a command or URL the user adds by hand.
//
// The Chief gets every connector that's turned on. Other agents only get the ones the Chief (or the user) gives them.
// Connector tools ask the user first unless the connector is set to "Allow without asking".
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';

const REGISTRY = process.env.RELAY_MCP_REGISTRY || 'https://registry.modelcontextprotocol.io';
const toolPrefix = (server) => `mcp__${String(server).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'connector';

export function createConnectors({ kvGet, kvSet, claudeBin, cwd, env }) {
  const cfg = () => ({ enabled: {}, installed: [], ...(kvGet('connectors') || {}) });
  const secrets = () => kvGet('connector_secrets') || {};
  const save = (c) => kvSet('connectors', c);

  // ── account connectors (from `claude mcp list`)
  let account = { at: 0, list: [], error: null, loading: null };
  function scanAccount(force) {
    if (account.loading) return account.loading;
    if (!force && account.at && Date.now() - account.at < 10 * 60e3) return Promise.resolve(account.list);
    account.loading = new Promise((resolve) => execFile(claudeBin, ['mcp', 'list'], { cwd, env, timeout: 90000, maxBuffer: 4e6 }, (err, out) => {
      const list = [];
      for (const line of String(out || '').split('\n')) {
        const m = line.match(/^(.+?): (.+) - (.+)$/); if (!m) continue;
        const server = m[1].trim(), status = m[3].replace(/^[^\w]+/, '').trim();
        const isAcct = server.startsWith('claude.ai ');
        list.push({ id: `acct:${server}`, source: isAcct ? 'account' : 'claude-code', server, name: isAcct ? server.slice(10) : server, detail: m[2].trim(),
          prefix: toolPrefix(server), status: /connected/i.test(status) ? 'connected' : /auth/i.test(status) ? 'needs-auth' : 'error', statusText: status });
      }
      account = { at: Date.now(), list, error: err && !list.length ? String(err.message).slice(0, 200) : null, loading: null };
      resolve(list);
    }));
    return account.loading;
  }

  // ── library search (official MCP Registry)
  const searchCache = new Map();
  async function search(q, cursor) {
    const key = `${q}|${cursor || ''}`; const hit = searchCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.v;
    const u = new URL('/v0/servers', REGISTRY); u.searchParams.set('limit', '40'); u.searchParams.set('version', 'latest');
    if (q) u.searchParams.set('search', q); if (cursor) u.searchParams.set('cursor', cursor);
    const r = await fetch(u, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`The connector library didn't answer (HTTP ${r.status}).`);
    const j = await r.json();
    const seen = new Set(); const items = [];
    for (const e of j.servers || []) {
      const n = normalize(e.server || e); if (!n || seen.has(n.name)) continue; seen.add(n.name); items.push(n);
    }
    const v = { items, next: j.metadata?.nextCursor || j.metadata?.next_cursor || null };
    searchCache.set(key, { at: Date.now(), v }); if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return v;
  }
  // Pick one way to run a registry server and list what the user must fill in.
  function normalize(s) {
    if (!s?.name) return null;
    const pub = s.name.split('/')[0].replace(/^(io\.github\.|com\.|ai\.|io\.|dev\.|app\.)/, '');
    const base = { name: s.name, title: s.title || prettyName(s.name), description: s.description || '', publisher: pub, repo: s.repository?.url || s.websiteUrl || null, version: s.version || '' };
    const remote = (s.remotes || []).find((x) => /streamable-http|http|sse/.test(x.type || ''));
    const pkg = (s.packages || []).find((p) => (p.transport?.type || 'stdio') === 'stdio' && ['npm', 'pypi', 'oci'].includes(p.registryType || p.registry_type));
    if (remote) {
      const fields = [];
      for (const v of Object.entries(remote.variables || {})) fields.push({ key: v[0], label: v[0], description: v[1]?.description || '', secret: !!v[1]?.isSecret, required: v[1]?.isRequired !== false, default: v[1]?.default || '' });
      for (const h of remote.headers || []) {
        const ph = [...String(h.value || '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        if (ph.length) for (const p of ph) { if (!fields.some((f) => f.key === p)) fields.push({ key: p, label: p.replace(/_/g, ' '), description: h.description || '', secret: h.isSecret !== false, required: !!h.isRequired }); }
        else fields.push({ key: `header:${h.name}`, label: h.name, description: h.description || '', secret: !!h.isSecret, required: !!h.isRequired });
      }
      return { ...base, kind: 'remote', transport: remote.type === 'sse' ? 'sse' : 'http', url: remote.url, headers: remote.headers || [], fields, needsKey: fields.some((f) => f.required), oauthLikely: !fields.length };
    }
    if (pkg) {
      const type = pkg.registryType || pkg.registry_type;
      const fields = (pkg.environmentVariables || pkg.environment_variables || []).map((v) => ({ key: `env:${v.name}`, label: v.name, description: v.description || '', secret: !!v.isSecret, required: !!v.isRequired, default: v.default || v.value || '' }));
      const runtime = { npm: 'Node.js (npx)', pypi: 'Python (uvx)', oci: 'Docker' }[type];
      return { ...base, kind: type, runtime, identifier: pkg.identifier, pkgVersion: pkg.version || '', args: (pkg.packageArguments || []).filter((a) => a.type === 'positional' && (a.value || a.default)).map((a) => a.value || a.default), fields, needsKey: fields.some((f) => f.required) };
    }
    return null; // nothing we can run (e.g. nuget-only, or remote without a URL)
  }
  const prettyName = (n) => n.split('/').pop().replace(/[-_](mcp|server|mcp-server)$/i, '').replace(/^mcp[-_]/i, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  // ── install / update / remove
  function install(entry, values = {}, { custom = false } = {}) {
    const c = cfg(); const sec = secrets();
    const id = `${custom ? 'custom' : 'lib'}:${slug(entry.title || entry.name)}-${crypto.randomBytes(2).toString('hex')}`;
    const keep = {}; const hidden = {};
    for (const f of entry.fields || []) {
      const v = String(values[f.key] ?? f.default ?? '').trim();
      if (f.required && !v) throw new Error(`${f.label} is required.`);
      if (v) (f.secret ? hidden : keep)[f.key] = v;
    }
    const item = { id, name: entry.title || entry.name, registryName: custom ? null : entry.name, description: entry.description || '', publisher: entry.publisher || '', repo: entry.repo || null,
      kind: entry.kind, transport: entry.transport || 'stdio', url: entry.url || null, headers: entry.headers || [], identifier: entry.identifier || null, pkgVersion: entry.pkgVersion || '',
      command: entry.command || null, cmdArgs: entry.cmdArgs || entry.args || [], fields: (entry.fields || []).map((f) => ({ ...f, default: undefined })), values: keep, addedAt: Date.now() };
    c.installed.push(item); c.enabled[id] = { on: true, ask: true };
    save(c); kvSet('connector_secrets', { ...sec, [id]: hidden });
    return item;
  }
  function update(id, { on, ask, values } = {}) {
    const c = cfg();
    if (!c.installed.some((x) => x.id === id) && !id.startsWith('acct:')) throw new Error('No such connector');
    const cur = c.enabled[id] || { on: false, ask: true };
    c.enabled[id] = { on: on === undefined ? cur.on : !!on, ask: ask === undefined ? cur.ask : !!ask };
    if (values) {
      const it = c.installed.find((x) => x.id === id); const sec = secrets(); const hidden = { ...(sec[id] || {}) };
      for (const f of it?.fields || []) { const v = values[f.key]; if (v === undefined || v === '') continue; if (f.secret) hidden[f.key] = String(v).trim(); else it.values[f.key] = String(v).trim(); }
      kvSet('connector_secrets', { ...sec, [id]: hidden });
    }
    save(c); return c.enabled[id];
  }
  function remove(id) {
    const c = cfg(); c.installed = c.installed.filter((x) => x.id !== id); delete c.enabled[id]; save(c);
    const sec = secrets(); delete sec[id]; kvSet('connector_secrets', sec);
  }

  // ── turn an installed connector into a Claude Code MCP server config
  const fill = (tpl, vals) => String(tpl || '').replace(/\{([^}]+)\}/g, (_, k) => vals[k] ?? '');
  function serverSpec(it) {
    const vals = { ...it.values, ...(secrets()[it.id] || {}) };
    if (it.kind === 'remote' || it.kind === 'custom-http') {
      const headers = {};
      for (const h of it.headers || []) { const v = /\{[^}]+\}/.test(h.value || '') ? fill(h.value, vals) : vals[`header:${h.name}`]; if (v) headers[h.name] = v; }
      for (const [k, v] of Object.entries(vals)) if (k.startsWith('header:') && !headers[k.slice(7)]) headers[k.slice(7)] = v;
      return { type: it.transport === 'sse' ? 'sse' : 'http', url: fill(it.url, vals), ...(Object.keys(headers).length ? { headers } : {}) };
    }
    const envVars = {}; for (const [k, v] of Object.entries(vals)) if (k.startsWith('env:')) envVars[k.slice(4)] = v;
    if (it.kind === 'npm') return { type: 'stdio', command: 'npx', args: ['-y', `${it.identifier}${it.pkgVersion ? '@' + it.pkgVersion : ''}`, ...(it.cmdArgs || [])], env: envVars };
    if (it.kind === 'pypi') return { type: 'stdio', command: 'uvx', args: [`${it.identifier}${it.pkgVersion ? '==' + it.pkgVersion : ''}`, ...(it.cmdArgs || [])], env: envVars };
    if (it.kind === 'oci') return { type: 'stdio', command: 'docker', args: ['run', '-i', '--rm', ...Object.keys(envVars).flatMap((k) => ['-e', k]), `${it.identifier}${it.pkgVersion && !it.identifier.includes(':') ? ':' + it.pkgVersion : ''}`, ...(it.cmdArgs || [])], env: envVars };
    return { type: 'stdio', command: it.command, args: it.cmdArgs || [], env: envVars }; // custom command
  }
  const serverKey = (it) => `c_${slug(it.name).replace(/-/g, '_').slice(0, 24)}_${it.id.slice(-4)}`;

  // ── what one agent run gets: extra MCP servers, tools to allow/deny, and whether to load account connectors at all
  function forAgent(agent, { gateway = false } = {}) {
    const c = cfg(); const grants = agent.kind === 'chief' ? null : new Set(JSON.parse(agent.connectors || '[]'));
    const allowedFor = (id) => c.enabled[id]?.on && (grants === null || grants.has(id));
    const mcpServers = {}, allow = [], deny = [], names = [];
    for (const it of c.installed) {
      if (!allowedFor(it.id)) continue;
      const key = serverKey(it); mcpServers[key] = serverSpec(it); names.push({ id: it.id, name: it.name });
      if (!c.enabled[it.id].ask) allow.push(`mcp__${key}`);
    }
    // account connectors: loaded by Claude Code itself; switch off every one this agent shouldn't have
    const acct = account.list; let wantAcct = false;
    for (const a of acct) {
      if (allowedFor(a.id) && !gateway) { wantAcct = true; names.push({ id: a.id, name: a.name }); if (!c.enabled[a.id].ask) allow.push(a.prefix); }
      else deny.push(a.prefix);
    }
    return { mcpServers, allow, deny, strict: !wantAcct, names };
  }

  // ── test a library/custom connector: start it, initialize, list tools
  async function test(id) {
    const it = cfg().installed.find((x) => x.id === id); if (!it) throw new Error('No such connector');
    return probe(serverSpec(it));
  }
  function probe(spec) {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay', version: '1' } } };
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
    if (spec.type === 'stdio') return new Promise((resolve) => {
      let p; try { p = spawn(spec.command, spec.args || [], { env: { ...env, ...(spec.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return resolve({ ok: false, error: e.message }); }
      let buf = '', errBuf = '', done = false;
      const finish = (r) => { if (done) return; done = true; clearTimeout(t); try { p.kill('SIGKILL'); } catch {} resolve(r); };
      const t = setTimeout(() => finish({ ok: false, error: `No answer after 90 seconds. ${errBuf.trim().slice(-200)}` }), 90000);
      p.on('error', (e) => finish({ ok: false, error: e.code === 'ENOENT' ? `"${spec.command}" isn't installed on this computer.` : e.message }));
      p.on('exit', (code) => finish({ ok: false, error: `It stopped (code ${code}). ${errBuf.trim().slice(-300)}` }));
      p.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-2000); });
      p.stdout.on('data', (d) => {
        buf += d; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.id === 1) { if (m.error) return finish({ ok: false, error: m.error.message }); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); p.stdin.write(JSON.stringify(list) + '\n'); }
          if (m.id === 2) return finish(m.error ? { ok: false, error: m.error.message } : { ok: true, tools: (m.result?.tools || []).map((x) => x.name) });
        }
      });
      p.stdin.write(JSON.stringify(init) + '\n');
    });
    return (async () => {
      try {
        const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(spec.headers || {}) };
        const post = async (msg, sid) => {
          const r = await fetch(spec.url, { method: 'POST', headers: { ...h, ...(sid ? { 'mcp-session-id': sid } : {}) }, body: JSON.stringify(msg), signal: AbortSignal.timeout(20000) });
          if (r.status === 401 || r.status === 403) { const e = new Error('It needs you to sign in or a valid key.'); e.auth = true; throw e; }
          if (!r.ok && r.status !== 202) throw new Error(`HTTP ${r.status}`);
          const text = await r.text(); const sidOut = r.headers.get('mcp-session-id') || sid;
          const jsons = /event-stream/.test(r.headers.get('content-type') || '') ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(Boolean) : text ? [JSON.parse(text)] : [];
          return { msg: jsons.find((x) => x.id === msg.id), sid: sidOut };
        };
        if (spec.type === 'sse') return { ok: true, tools: [], note: 'Older SSE connector: added, but Codaly can only test it during a run.' };
        const a = await post(init);
        if (a.msg?.error) return { ok: false, error: a.msg.error.message };
        await fetch(spec.url, { method: 'POST', headers: { ...h, ...(a.sid ? { 'mcp-session-id': a.sid } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), signal: AbortSignal.timeout(10000) }).catch(() => {});
        const b = await post(list, a.sid);
        return b.msg?.error ? { ok: false, error: b.msg.error.message } : { ok: true, tools: (b.msg?.result?.tools || []).map((x) => x.name) };
      } catch (e) { return { ok: false, needsAuth: !!e.auth, error: e.message }; }
    })();
  }

  function publicState() {
    const c = cfg();
    return {
      account: account.list.map((a) => ({ ...a, on: !!c.enabled[a.id]?.on, ask: c.enabled[a.id]?.ask !== false })),
      accountScanned: account.at, accountLoading: !!account.loading, accountError: account.error,
      installed: c.installed.map((it) => ({ id: it.id, name: it.name, description: it.description, publisher: it.publisher, repo: it.repo, kind: it.kind, registryName: it.registryName,
        url: it.url, command: it.command, identifier: it.identifier, runtime: { npm: 'Node.js (npx)', pypi: 'Python (uvx)', oci: 'Docker' }[it.kind] || null,
        fields: it.fields.map((f) => ({ ...f, set: f.secret ? !!secrets()[it.id]?.[f.key] : undefined, value: f.secret ? undefined : it.values[f.key] || '' })),
        on: !!c.enabled[it.id]?.on, ask: c.enabled[it.id]?.ask !== false })),
    };
  }
  // short list for prompts and pickers
  function enabledList() {
    const c = cfg();
    return [...account.list.filter((a) => c.enabled[a.id]?.on).map((a) => ({ id: a.id, name: a.name, description: `${a.source === 'account' ? 'Claude account connector' : 'Claude Code server'}` })),
      ...c.installed.filter((it) => c.enabled[it.id]?.on).map((it) => ({ id: it.id, name: it.name, description: it.description.slice(0, 120) }))];
  }
  const isEnabled = (id) => !!cfg().enabled[id]?.on;

  return { scanAccount, search, install, update, remove, forAgent, test, probe, publicState, enabledList, isEnabled, normalize };
}
