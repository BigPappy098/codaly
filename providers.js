// AI providers. Every agent is a Claude Code process; this decides which backend it talks to.
//   claude  : Claude models through the user's own Claude Code login (default) or an Anthropic API key
//   openrouter / local : any model through Claude Code's gateway support (ANTHROPIC_BASE_URL).
//     (Anthropic doesn't officially support non-Claude models through gateways.) The user picks which models
//     exist and can limit each one with a note; the Chief decides which to use per job.
// Model ids: 'haiku' | 'sonnet' | 'opus' | 'fable' for Claude; 'or:<vendor/model>' for OpenRouter; 'local:<name>' for local.
import { spawn } from 'node:child_process';

export const CLAUDE_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const CLAUDE_INFO = {
  haiku: { label: 'Haiku', note: 'fast and light, for simple jobs' },
  sonnet: { label: 'Sonnet', note: 'balanced, for most work' },
  opus: { label: 'Opus', note: 'strong reasoning, uses more' },
  fable: { label: 'Fable', note: 'most capable, for the hardest work' },
};
const LOCAL_KINDS = {
  ollama: { label: 'Ollama', baseUrl: 'http://localhost:11434', token: 'ollama' },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://localhost:1234', token: 'lmstudio' },
  custom: { label: 'Custom (llama.cpp, vLLM, …)', baseUrl: 'http://localhost:8080', token: 'local' },
};
const OPENROUTER_BASE = 'https://openrouter.ai/api'; // Claude Code appends /v1/messages itself

export const providerOf = (model) => (String(model).startsWith('or:') ? 'openrouter' : String(model).startsWith('local:') ? 'local' : 'claude');
export const isClaude = (model) => providerOf(model) === 'claude';
const bareId = (model) => String(model).replace(/^(or|local):/, '');

export function createProviders({ kvGet, kvSet }) {
  const DEFAULTS = {
    claudeAuth: 'login', // 'login' (the user's own Claude Code) or 'apikey'
    openrouter: { enabled: false, models: [] },
    local: { enabled: false, kind: 'ollama', baseUrl: LOCAL_KINDS.ollama.baseUrl, contextTokens: 64000, models: [] },
  };
  // a chosen model: { id, use: 'any' | 'limited', note } (older configs stored plain ids)
  const normModels = (list) => (list || []).map((m) => (typeof m === 'string' ? { id: m, use: 'any', note: '' } : { id: String(m.id), use: m.use === 'limited' ? 'limited' : 'any', note: String(m.note || '').slice(0, 300) }));
  const cfg = () => {
    const c = kvGet('providers', {});
    const out = { ...DEFAULTS, ...c, openrouter: { ...DEFAULTS.openrouter, ...c.openrouter }, local: { ...DEFAULTS.local, ...c.local } };
    out.openrouter.models = normModels(out.openrouter.models); out.local.models = normModels(out.local.models);
    return out;
  };
  const secrets = () => kvGet('provider_secrets', {}); // never sent to the browser
  const hint = (s) => (s ? `…${String(s).slice(-4)}` : '');

  function publicState() {
    const c = cfg(), s = secrets();
    return { ...c, anthropicKey: hint(s.anthropicKey), openrouterKey: hint(s.openrouterKey), localToken: hint(s.localToken), localKinds: Object.fromEntries(Object.entries(LOCAL_KINDS).map(([k, v]) => [k, { label: v.label, baseUrl: v.baseUrl }])) };
  }

  // every model the Chief (and the user) can pick right now
  function catalog() {
    const c = cfg(), s = secrets();
    const list = [];
    const claudeReady = c.claudeAuth === 'login' || !!s.anthropicKey;
    if (claudeReady) for (const m of CLAUDE_MODELS) list.push({ id: m, label: CLAUDE_INFO[m].label, provider: 'claude', note: CLAUDE_INFO[m].note, use: 'any' });
    if (c.openrouter.enabled && s.openrouterKey) for (const m of c.openrouter.models) list.push({ id: `or:${m.id}`, label: m.id.split('/').pop(), provider: 'openrouter', note: m.note || `via OpenRouter (${m.id})`, use: m.use, userNote: m.note });
    if (c.local.enabled) for (const m of c.local.models) list.push({ id: `local:${m.id}`, label: m.id, provider: 'local', note: m.note || `local model on this computer (${LOCAL_KINDS[c.local.kind]?.label || 'local'})`, use: m.use, userNote: m.note });
    return list;
  }
  const isAvailable = (model) => catalog().some((m) => m.id === model);

  // the CLI flags + environment for one agent run
  function runSetup(model) {
    const c = cfg(), s = secrets();
    const env = { ...process.env };
    // never let a key from the surrounding environment silently change who pays
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) delete env[k];
    const p = providerOf(model);
    if (p === 'claude') {
      if (c.claudeAuth === 'apikey') { if (!s.anthropicKey) throw new Error('Claude is set to use an Anthropic API key, but none is saved (Settings → AI providers).'); env.ANTHROPIC_API_KEY = s.anthropicKey; }
      return { env, model, gateway: false };
    }
    const id = bareId(model);
    if (p === 'openrouter') {
      if (!s.openrouterKey) throw new Error('OpenRouter is not set up (Settings → AI providers).');
      Object.assign(env, { ANTHROPIC_BASE_URL: OPENROUTER_BASE, ANTHROPIC_AUTH_TOKEN: s.openrouterKey, ANTHROPIC_API_KEY: '' });
    } else {
      Object.assign(env, { ANTHROPIC_BASE_URL: c.local.baseUrl.replace(/\/$/, ''), ANTHROPIC_AUTH_TOKEN: s.localToken || LOCAL_KINDS[c.local.kind]?.token || 'local', ANTHROPIC_API_KEY: '',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(c.local.contextTokens || 64000) });
    }
    // point every model slot at the chosen model, and drop Claude-only extras the backend may reject
    Object.assign(env, { ANTHROPIC_DEFAULT_OPUS_MODEL: id, ANTHROPIC_DEFAULT_SONNET_MODEL: id, ANTHROPIC_DEFAULT_HAIKU_MODEL: id, ANTHROPIC_DEFAULT_FABLE_MODEL: id,
      ANTHROPIC_SMALL_FAST_MODEL: id, CLAUDE_CODE_SUBAGENT_MODEL: id, CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
      MAX_THINKING_TOKENS: '0', // Claude Code would ask unknown models for adaptive thinking, which many backends reject
    });
    return { env, model: id, gateway: true };
  }

  const dedupe = (list) => [...new Map(list.map((m) => [m.id, m])).values()];
  function update(b) {
    const c = cfg(), s = secrets();
    if (['login', 'apikey'].includes(b.claudeAuth)) c.claudeAuth = b.claudeAuth;
    if (typeof b.anthropicKey === 'string') { const k = b.anthropicKey.trim(); if (k && !/^sk-ant-/.test(k)) throw new Error('That doesn\'t look like an Anthropic API key (it starts with "sk-ant-").'); if (k) s.anthropicKey = k; else if (b.anthropicKey === '') delete s.anthropicKey; }
    if (b.openrouter) {
      if (typeof b.openrouter.enabled === 'boolean') c.openrouter.enabled = b.openrouter.enabled;
      if (Array.isArray(b.openrouter.models)) c.openrouter.models = dedupe(normModels(b.openrouter.models).filter((m) => /^[~\w.\-]+\/[\w.:\-]+$/.test(m.id))).slice(0, 50);
      if (typeof b.openrouter.key === 'string' && b.openrouter.key.trim()) { const k = b.openrouter.key.trim(); if (!/^sk-or-/.test(k)) throw new Error('That doesn\'t look like an OpenRouter key (it starts with "sk-or-").'); s.openrouterKey = k; }
    }
    if (b.local) {
      if (typeof b.local.enabled === 'boolean') c.local.enabled = b.local.enabled;
      if (LOCAL_KINDS[b.local.kind]) { if (c.local.kind !== b.local.kind && !b.local.baseUrl) c.local.baseUrl = LOCAL_KINDS[b.local.kind].baseUrl; c.local.kind = b.local.kind; }
      if (typeof b.local.baseUrl === 'string' && b.local.baseUrl.trim()) { const u = new URL(b.local.baseUrl.trim()); c.local.baseUrl = `${u.protocol}//${u.host}`; }
      if (Number(b.local.contextTokens) >= 4000) c.local.contextTokens = Math.min(2_000_000, Math.round(Number(b.local.contextTokens)));
      if (Array.isArray(b.local.models)) c.local.models = dedupe(normModels(b.local.models).filter((m) => /^[\w.:\-\/]+$/.test(m.id))).slice(0, 50);
      if (typeof b.local.token === 'string') { if (b.local.token.trim()) s.localToken = b.local.token.trim(); else delete s.localToken; }
    }
    kvSet('providers', c); kvSet('provider_secrets', s);
    return publicState();
  }

  // what a provider offers, for the picker
  async function listModels(p) {
    const c = cfg(), s = secrets(); const t = AbortSignal.timeout(8000);
    if (p === 'openrouter') {
      const r = await fetch('https://openrouter.ai/api/v1/models?supported_parameters=tools', { headers: s.openrouterKey ? { authorization: `Bearer ${s.openrouterKey}` } : {}, signal: t });
      if (!r.ok) throw new Error(`OpenRouter answered HTTP ${r.status}`);
      const j = await r.json();
      return (j.data || []).map((m) => ({ id: m.id, name: m.name, context: m.context_length, price: m.pricing ? `$${(Number(m.pricing.prompt) * 1e6).toFixed(2)} / $${(Number(m.pricing.completion) * 1e6).toFixed(2)} per M tokens` : '' }))
        .sort((a, b) => (/^anthropic\//.test(b.id) - /^anthropic\//.test(a.id)) || a.id.localeCompare(b.id));
    }
    if (p === 'local') {
      const base = c.local.baseUrl.replace(/\/$/, '');
      try {
        if (c.local.kind === 'ollama') { const j = await (await fetch(`${base}/api/tags`, { signal: t })).json(); return (j.models || []).map((m) => ({ id: m.name, name: m.name, size: m.details?.parameter_size })); }
        if (c.local.kind === 'lmstudio') { const j = await (await fetch(`${base}/api/v1/models`, { headers: s.localToken ? { authorization: `Bearer ${s.localToken}` } : {}, signal: t })).json(); return (j.models || j.data || []).filter((m) => (m.type || 'llm') === 'llm').map((m) => ({ id: m.key || m.id, name: m.display_name || m.key || m.id, tools: m.capabilities?.trained_for_tool_use, context: m.max_context_length })); }
        const j = await (await fetch(`${base}/v1/models`, { signal: t })).json(); return (j.data || []).map((m) => ({ id: m.id, name: m.id }));
      } catch (e) { throw new Error(`Couldn't reach ${LOCAL_KINDS[c.local.kind]?.label || 'the local server'} at ${base}. Is it running? (${e.cause?.code || e.name})`); }
    }
    throw new Error('Unknown provider');
  }

  // run one tiny real request through Claude Code with this model's settings
  function test(claudeBin, model) {
    return new Promise((resolve) => {
      let setup; try { setup = runSetup(model); } catch (e) { return resolve({ ok: false, error: e.message }); }
      const t0 = Date.now(); let out = '', err = '';
      const args = ['-p', 'Reply with exactly: OK', '--output-format', 'json', '--model', setup.model, '--tools', '', '--no-session-persistence'];
      const p = spawn(claudeBin, args, { env: setup.env, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => p.kill('SIGKILL'), 90000);
      p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
      p.on('close', () => {
        clearTimeout(timer);
        try { const j = JSON.parse(out); resolve(j.is_error ? { ok: false, error: String(j.result).slice(0, 400) } : { ok: true, reply: String(j.result).trim().slice(0, 80), seconds: Math.round((Date.now() - t0) / 100) / 10 }); }
        catch { resolve({ ok: false, error: (err || out || 'No response').trim().slice(0, 400) }); }
      });
    });
  }

  return { catalog, isAvailable, runSetup, update, publicState, listModels, test };
}
