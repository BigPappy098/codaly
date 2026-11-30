#!/usr/bin/env node
// MCP server: gives an agent control of its own isolated computer (a Docker desktop).
// Shell, files, screenshots, mouse and keyboard, all executed inside the container.
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const C = process.env.RELAY_CONTAINER;
// Ask Codaly to wake this agent's computer (boots it on first use), optionally switching its mode.
async function wake(mode) {
  const r = await fetch(`${process.env.RELAY_URL}/internal/computer`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-token': process.env.RELAY_TOKEN, 'x-relay-agent': process.env.RELAY_AGENT_ID }, body: JSON.stringify(mode ? { mode } : {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Could not start your computer');
  return j;
}
const DESKTOP_TOOLS = new Set(['screenshot', 'click', 'type', 'key', 'scroll', 'launch']);
const W = 1440, H = 900;

function dexec(args, { input, timeoutMs = 120000, binary = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn('docker', ['exec', ...(input !== undefined ? ['-i'] : []), '-u', 'agent', '-e', 'DISPLAY=:1', '-w', '/home/agent', C, ...args]);
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => err.push(d));
    const t = setTimeout(() => { p.kill('SIGKILL'); err.push(Buffer.from(`\n[timed out after ${timeoutMs / 1000}s]`)); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); const o = Buffer.concat(out); resolve({ code, stdout: binary ? o : o.toString(), stderr: Buffer.concat(err).toString() }); });
    if (input !== undefined) p.stdin.end(input);
  });
}
const sh = (cmd, opts) => dexec(['bash', '-lc', cmd], opts);
const clip = (s, n = 30000) => (s.length > n ? s.slice(0, n / 2) + `\n…[${s.length - n} chars cut]…\n` + s.slice(-n / 2) : s);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function screenshot() {
  const r = await dexec(['bash', '-c', 'import -window root -quality 80 jpg:- 2>/dev/null'], { binary: true, timeoutMs: 20000 });
  if (!r.stdout.length) throw new Error('Screenshot failed: ' + r.stderr);
  return { type: 'image', data: r.stdout.toString('base64'), mimeType: 'image/jpeg' };
}
const XKEY = { enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'BackSpace', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right', space: 'space', pageup: 'Prior', pagedown: 'Next', home: 'Home', end: 'End', cmd: 'super', win: 'super', meta: 'super', ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift' };
const xkeys = (k) => k.split(/\s+/).map((combo) => combo.split('+').map((p) => XKEY[p.toLowerCase()] || p).join('+')).join(' ');

const TOOLS = [
  { name: 'shell', description: 'Run a bash command on your own isolated Linux computer (Debian, you are user "agent" with passwordless sudo; Python, Node, git, ffmpeg, ImageMagick available; apt works). Returns stdout, stderr and exit code. Home /home/agent persists. /shared is the team folder.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_sec: { type: 'number', description: 'Default 120, max 1800.' } }, required: ['command'] } },
  { name: 'read_file', description: 'Read a text file from your computer.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Create or overwrite a file on your computer (parent dirs are created).', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'screenshot', description: `Take a screenshot of your computer's desktop (${W}x${H}). Use it with click/type/key to operate any GUI app. For websites, prefer the browser_* tools.`, inputSchema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Mouse click at desktop pixel coordinates (from a screenshot).', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' }, screenshot_after: { type: 'boolean' } }, required: ['x', 'y'] } },
  { name: 'type', description: 'Type text with the keyboard into the focused window.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, screenshot_after: { type: 'boolean' } }, required: ['text'] } },
  { name: 'key', description: 'Press keys / shortcuts, e.g. "Enter", "ctrl+l", "ctrl+shift+t", "alt+F4". Space-separate for a sequence.', inputSchema: { type: 'object', properties: { keys: { type: 'string' }, screenshot_after: { type: 'boolean' } }, required: ['keys'] } },
  { name: 'scroll', description: 'Scroll at a position.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number', description: 'Wheel clicks, default 5.' }, screenshot_after: { type: 'boolean' } }, required: ['direction'] } },
  { name: 'use_desktop', description: 'Switch your computer to DESKTOP mode: a full desktop the user can watch and take over, needed for screenshot/click/type/key/scroll/launch. Costs about 3x the memory of light mode. Files and browser logins are kept, but the browser restarts.', inputSchema: { type: 'object', properties: {} } },
  { name: 'use_light', description: 'Switch your computer back to LIGHT mode (headless browser, no desktop) to save memory. Files and browser logins are kept.', inputSchema: { type: 'object', properties: {} } },
  { name: 'launch', description: 'Start a GUI app in the background on your desktop, e.g. "xterm" or "chromium https://example.com".', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
];

async function runTool(name, a) {
  const after = async (text) => (a.screenshot_after ? [{ type: 'text', text }, await screenshot()] : [{ type: 'text', text }]);
  switch (name) {
    case 'shell': {
      const r = await sh(a.command, { timeoutMs: Math.min(1800, a.timeout_sec || 120) * 1000 });
      return [{ type: 'text', text: clip(`exit ${r.code}\n${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`) }];
    }
    case 'read_file': {
      const r = await dexec(['cat', a.path]);
      if (r.code) throw new Error(r.stderr.trim() || 'read failed');
      return [{ type: 'text', text: clip(r.stdout, 100000) }];
    }
    case 'write_file': {
      const r = await dexec(['bash', '-c', `mkdir -p "$(dirname ${q(a.path)})" && cat > ${q(a.path)}`], { input: a.content });
      if (r.code) throw new Error(r.stderr.trim() || 'write failed');
      return [{ type: 'text', text: `Wrote ${Buffer.byteLength(a.content)} bytes to ${a.path}` }];
    }
    case 'screenshot': return [await screenshot()];
    case 'click': {
      const btn = { left: 1, middle: 2, right: 3 }[a.button || 'left'];
      await sh(`xdotool mousemove ${Math.round(a.x)} ${Math.round(a.y)} click ${a.double ? '--repeat 2 ' : ''}${btn}`);
      return after(`Clicked ${a.button || 'left'} at (${a.x}, ${a.y})`);
    }
    case 'type': await sh(`xdotool type --delay 12 -- ${q(a.text)}`); return after(`Typed ${a.text.length} chars`);
    case 'key': await sh(`xdotool key -- ${xkeys(a.keys)}`); return after(`Pressed ${a.keys}`);
    case 'scroll': {
      const b = { up: 4, down: 5, left: 6, right: 7 }[a.direction];
      const pos = a.x !== undefined ? `mousemove ${Math.round(a.x)} ${Math.round(a.y)} ` : '';
      await sh(`xdotool ${pos}click --repeat ${Math.min(30, a.amount || 5)} ${b}`);
      return after(`Scrolled ${a.direction}`);
    }
    case 'launch': await sh(`nohup ${a.command} >/dev/null 2>&1 &`); return [{ type: 'text', text: `Launched: ${a.command}` }];
    default: throw new Error(`Unknown tool ${name}`);
  }
}

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m; if (id === undefined) return;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'relay-workstation', version: '0.1.0' } } });
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    try {
      const name = params.name;
      if (name === 'use_desktop' || name === 'use_light') {
        const j = await wake(name === 'use_desktop' ? 'desktop' : 'light');
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: j.switched ? `Your computer is now in ${j.mode} mode. If a browser tool fails once, just retry it.` : `Already in ${j.mode} mode.` }] } });
      }
      const j = await wake();
      if (j.mode !== 'desktop' && DESKTOP_TOOLS.has(name)) throw new Error('Your computer is in LIGHT mode (no desktop). Use the browser_* tools for websites, or call use_desktop first if you really need a GUI.');
      return send({ jsonrpc: '2.0', id, result: { content: await runTool(name, params.arguments || {}) } });
    }
    catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true } }); }
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
