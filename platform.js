// Platform helpers: everything that differs between Linux, macOS and the packaged desktop app lives here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const IS_MAC = process.platform === 'darwin';
const HOME = os.homedir();
const exists = (p) => { try { return !!p && fs.existsSync(p); } catch { return false; } };
const which = (name) => {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) { const p = path.join(dir, name); if (exists(p)) return p; }
  return null;
};

// Where Codaly keeps its database and agent workspaces. The desktop app passes its own folder
// (~/Library/Application Support/Codaly); a source checkout keeps using ./data and ./workspaces.
export function dirs(root) {
  const base = process.env.RELAY_HOME || null;
  return {
    data: process.env.RELAY_DATA_DIR || (base ? path.join(base, 'data') : path.join(root, 'data')),
    workspaces: process.env.RELAY_WORKSPACES_DIR || (base ? path.join(base, 'workspaces') : path.join(root, 'workspaces')),
  };
}

// The user's own Claude Code CLI. Apps launched from Finder don't inherit the shell PATH, so look in the usual places too.
export function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  return which('claude') || [
    path.join(HOME, '.local', 'bin', 'claude'), path.join(HOME, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude',
  ].find(exists) || 'claude';
}

// The macOS Tailscale app binary runs as a CLI only when TERM is set; launched from Finder there is none,
// so it silently starts its GUI instead (exit 0, no output). Always pass TERM.
export const tsEnv = () => ({ ...process.env, TERM: process.env.TERM || 'xterm-256color' });
export const isAppBinary = (bin) => /\.app\/Contents\/MacOS\//.test(bin);
// Human-readable OS for agent prompts, e.g. "macOS 13 (Intel)"
export function osLabel() {
  if (process.platform === 'darwin') {
    let v = ''; try { v = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 3000 }).trim(); } catch {}
    return `macOS ${v || ''}${process.arch === 'arm64' ? ' (Apple Silicon)' : ' (Intel)'}`.replace('  ', ' ');
  }
  return process.platform === 'win32' ? 'Windows' : 'Linux';
}
export function macMajor() {
  if (process.platform !== 'darwin') return null;
  try { return Number(execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 3000 }).split('.')[0]); } catch { return null; }
}
export function findTailscale() {
  return which('tailscale') || ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'].find(exists) || 'tailscale';
}

// A Chromium for agents working directly on this machine (headless): newest Playwright build, else an installed Chrome.
export function findChrome() {
  const cache = IS_MAC ? path.join(HOME, 'Library', 'Caches', 'ms-playwright') : path.join(HOME, '.cache', 'ms-playwright');
  try {
    const dirsFound = fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1]);
    for (const d of dirsFound) {
      const candidates = IS_MAC
        ? ['chrome-mac-arm64', 'chrome-mac'].flatMap((sub) => [path.join(cache, d, sub, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'), path.join(cache, d, sub, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')])
        : [path.join(cache, d, 'chrome-linux64', 'chrome'), path.join(cache, d, 'chrome-linux', 'chrome')];
      const hit = candidates.find(exists); if (hit) return hit;
    }
  } catch {}
  return (IS_MAC
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']).find(exists) || null;
}

// Memory the OS could hand to new work right now, in MB.
let memCache = { at: 0, mb: 4096 };
export function memAvailMB() {
  if (Date.now() - memCache.at < 2000) return memCache.mb;
  let mb = null;
  try {
    if (process.platform === 'linux') {
      const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/); if (m) mb = Number(m[1]) / 1024;
    } else if (IS_MAC) {
      // free + inactive + speculative + purgeable pages are available to apps (os.freemem() only counts "free")
      const out = execFileSync('vm_stat', { encoding: 'utf8', timeout: 2000 });
      const page = Number(out.match(/page size of (\d+) bytes/)?.[1] || 16384);
      const pages = (k) => Number(out.match(new RegExp(`Pages ${k}:\\s+(\\d+)`))?.[1] || 0);
      mb = ((pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page) / 1048576;
    }
  } catch {}
  if (mb === null) mb = os.freemem() / 1048576;
  memCache = { at: Date.now(), mb };
  return mb;
}

// How to run Codaly's helper scripts (MCP servers). Inside the desktop app process.execPath is Electron,
// which behaves as plain Node when ELECTRON_RUN_AS_NODE is set.
export const nodeCommand = process.execPath;
export const nodeEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
