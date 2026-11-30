// Shared helpers for Codaly's end-to-end tests.
// UI tests drive a real browser (Playwright's Chromium); agent tests talk to a running Codaly.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = path.join(ROOT, 'tests', 'output');
fs.mkdirSync(OUT, { recursive: true });
export const BASE = process.env.RELAY_URL || 'http://127.0.0.1:4777';
const H = { 'content-type': 'application/json', 'x-relay': '1' };

export const api = async (p, body, method = 'POST') => (await fetch(BASE + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined })).json();
export const state = async () => (await fetch(BASE + '/api/state')).json();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const waitFor = async (fn, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(1500); } return null; };
export const docker = (...a) => { try { return execFileSync('docker', a, { encoding: 'utf8' }).trim(); } catch { return ''; } };
export function db() { const { DatabaseSync } = require('node:sqlite'); return new DatabaseSync(path.join(ROOT, 'data', 'relay.db')); }

let failed = 0;
export const check = (label, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  · ' + String(extra).replace(/\s+/g, ' ').slice(0, 200) : ''}`); };
export const finish = () => { console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed'); process.exitCode = failed ? 1 : 0; };

// Chromium: PLAYWRIGHT_CHROMIUM, or the newest browser in Playwright's cache.
export async function launch() {
  const { chromium } = require('playwright-core');
  let executablePath = process.env.PLAYWRIGHT_CHROMIUM;
  if (!executablePath) {
    const base = path.join(os.homedir(), '.cache', 'ms-playwright');
    const dir = fs.existsSync(base) && fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
    executablePath = dir && path.join(base, dir, 'chrome-linux64', 'chrome');
  }
  return chromium.launch({ executablePath, headless: true });
}
export const chromium = () => require('playwright-core').chromium;

// Cloud tests overwrite the cloud settings (fake routine/token). Back up the exact saved row and restore it afterwards,
// so a real setup (whose token the API never exposes) survives the test.
export function backupCloudSettings() {
  const d = db(); const row = d.prepare("SELECT v FROM kv WHERE k='cloud'").get();
  return async () => {
    const w = db();
    if (row) w.prepare("INSERT INTO kv(k,v) VALUES('cloud',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(row.v);
    else w.prepare("DELETE FROM kv WHERE k='cloud'").run();
    await api('/api/cloud/check', { publicUrl: '' }).catch(() => {}); // nudge the server; settings are read fresh on each use
  };
}

// Tests run in a throwaway workflow so they never touch the user's real chats; cleanup() deletes it.
export async function sandbox() {
  const { workflow } = await api('/api/workflows', { name: 'Test sandbox', icon: '🧪', template_id: 'tpl-blank' });
  return { wf: workflow.id, chief: `chief-${workflow.id}`, cleanup: () => api(`/api/workflows/${workflow.id}`, null, 'DELETE') };
}
