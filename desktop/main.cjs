// Codaly desktop app (Electron). Runs the Codaly server in the background and shows the dashboard in a window,
// with a menu-bar/tray icon, start-at-login, and a "new version available" notice from GitHub Releases.
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, Notification, dialog, ipcMain } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const PKG = require(path.join(ROOT, 'package.json'));
const REPO = (PKG.repository?.url || PKG.repository || '').replace(/^.*github\.com[/:]/, '').replace(/\.git$/, '') || 'BigPappy098/codaly';
let win = null, tray = null, server = null, port = null, quitting = false, update = null, lastStatus = '';

if (process.env.RELAY_APP_HOME) app.setPath('userData', process.env.RELAY_APP_HOME); // tests / portable use
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWindow());

// GUI apps on macOS don't get the shell PATH, so Claude Code / Docker / Tailscale wouldn't be found. Borrow it.
function shellPath() {
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/Applications/Docker.app/Contents/Resources/bin'];
  let fromShell = '';
  if (process.platform !== 'win32') {
    try { fromShell = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 5000 }).trim(); } catch {}
  }
  return [...new Set([...fromShell.split(':'), ...extra, ...(process.env.PATH || '').split(':')].filter(Boolean))].join(':');
}
const freePort = (start) => new Promise((resolve) => {
  const s = net.createServer(); s.once('error', () => resolve(freePort(start + 1)));
  s.listen(start, '127.0.0.1', () => s.close(() => resolve(start)));
});

// Codaly used to be called Relay: bring over the old app's data (and the agents' Claude Code memory) once.
function migrateFromRelay(home) {
  try {
    const old = path.join(app.getPath('appData'), 'Relay');
    if (old === home || fs.existsSync(path.join(home, 'data', 'relay.db')) || !fs.existsSync(path.join(old, 'data', 'relay.db'))) return;
    fs.mkdirSync(home, { recursive: true });
    for (const d of ['data', 'workspaces']) if (fs.existsSync(path.join(old, d))) fs.cpSync(path.join(old, d), path.join(home, d), { recursive: true });
    // Claude Code keeps each agent's conversation under a folder named after its working directory
    const enc = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
    const proj = path.join(os.homedir(), '.claude', 'projects'); const from = enc(path.join(old, 'workspaces')), to = enc(path.join(home, 'workspaces'));
    if (fs.existsSync(proj)) for (const d of fs.readdirSync(proj)) if (d.startsWith(from) && !fs.existsSync(path.join(proj, to + d.slice(from.length)))) fs.cpSync(path.join(proj, d), path.join(proj, to + d.slice(from.length)), { recursive: true });
    fs.writeFileSync(path.join(old, 'MOVED-TO-CODALY.txt'), `Relay is now Codaly. Your data was copied to ${home} on ${new Date().toISOString()}.\nYou can delete Relay.app and this folder.\n`);
  } catch (e) { console.error('migration from Relay failed:', e); }
}

async function startServer() {
  port = await freePort(4777);
  const inbox = await freePort(4790 === port ? 4791 : 4790);
  const home = app.getPath('userData');
  migrateFromRelay(home);
  fs.mkdirSync(home, { recursive: true });
  const log = fs.createWriteStream(path.join(home, 'codaly.log'), { flags: 'a' });
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PATH: shellPath(), ELECTRON_RUN_AS_NODE: '1', RELAY_HOME: home, PORT: String(port), CLOUD_INBOX_PORT: String(inbox), NODE_NO_WARNINGS: '1' },
  });
  server.stdout.pipe(log); server.stderr.pipe(log);
  server.on('exit', (code) => {
    server = null;
    if (!quitting) { log.write(`\n[relay exited with ${code}; restarting]\n`); setTimeout(startServer, 2000); }
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/state`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  dialog.showErrorBox('Codaly could not start', `See the log at ${path.join(home, 'codaly.log')}`);
}

function showWindow() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 380, minHeight: 600, backgroundColor: '#05060a', title: 'Codaly', show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  win.loadURL(`http://127.0.0.1:${port}/`);
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => { if (update) sendUpdate(); });
  // our own pages (file viewer, agent screens) open in-app; everything else in the default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: '#05060a', autoHideMenuBar: true } };
    shell.openExternal(url); return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`http://127.0.0.1:${port}/`)) { e.preventDefault(); shell.openExternal(url); } });
  // closing the window keeps agents running in the background
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); if (process.platform === 'darwin') app.dock?.hide(); } });
  win.on('show', () => { if (process.platform === 'darwin') app.dock?.show(); });
}

// ── menu-bar / tray
async function refreshTray() {
  if (!tray) return;
  let status = 'Starting…', paused = false;
  try {
    const st = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    const working = st.agents.filter((a) => !a.archived && ['working', 'waiting'].includes(a.status)).length;
    status = `${working ? `${working} working` : 'Idle'}${st.approvals.length ? ` · ${st.approvals.length} need you` : ''}`;
    paused = !!st.settings?.paused;
    if (st.approvals.length && !lastStatus.includes('need you') && Notification.isSupported() && !win?.isFocused()) new Notification({ title: 'Codaly needs you', body: `${st.approvals.length} approval${st.approvals.length > 1 ? 's' : ''} or question${st.approvals.length > 1 ? 's' : ''} waiting` }).show();
  } catch {}
  lastStatus = status;
  tray.setToolTip(`Codaly: ${status}`);
  if (process.platform === 'darwin') tray.setTitle(status.startsWith('Idle') ? '' : ` ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Codaly: ${status}`, enabled: false },
    { type: 'separator' },
    { label: 'Open Codaly', click: showWindow },
    { label: paused ? 'Resume team' : 'Pause team', click: () => fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay': '1' }, body: JSON.stringify({ paused: !paused }) }).then(refreshTray) },
    { type: 'separator' },
    { label: 'Start at login', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked, openAsHidden: true }) },
    update ? { label: `Download Codaly ${update.version}…`, click: () => shell.openExternal(update.url) } : { label: 'Check for updates', click: () => checkUpdate(true) },
    { label: 'Show log file', click: () => shell.showItemInFolder(path.join(app.getPath('userData'), 'codaly.log')) },
    { type: 'separator' },
    { label: 'Quit Codaly (stops all agents)', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ── updates: compare with the latest GitHub release; the user downloads the new file and replaces the app
const newer = (a, b) => { const pa = a.split('.').map(Number), pb = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); } return false; };
function sendUpdate() { win?.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('relay-update', { detail: ${JSON.stringify(update)} }))`).catch(() => {}); }
async function checkUpdate(manual) {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json' } });
    if (!r.ok) { if (manual) dialog.showMessageBox({ message: 'No published releases found yet.' }); return; }
    const rel = await r.json(); const version = String(rel.tag_name || '').replace(/^v/, '');
    if (!version || !newer(version, app.getVersion())) { if (manual) dialog.showMessageBox({ message: `You have the latest version (${app.getVersion()}).` }); return; }
    const want = process.platform === 'darwin' ? /\.dmg$/i : process.platform === 'win32' ? /\.exe$/i : /\.AppImage$/i;
    const asset = (rel.assets || []).find((a) => want.test(a.name) && (process.arch === 'arm64' ? /arm64|universal/i.test(a.name) || !/x64/i.test(a.name) : !/arm64/i.test(a.name)));
    const first = !update || update.version !== version;
    update = { version, url: asset?.browser_download_url || rel.html_url, notes: rel.html_url };
    sendUpdate(); refreshTray();
    if (first && Notification.isSupported()) { const n = new Notification({ title: `Codaly ${version} is available`, body: 'Click to download. Then drag the new Codaly into Applications to replace this one.' }); n.on('click', () => shell.openExternal(update.url)); n.show(); }
  } catch {}
}

ipcMain.handle('relay:get-login', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('relay:set-login', (_, on) => { app.setLoginItemSettings({ openAtLogin: on, openAsHidden: true }); refreshTray(); return app.getLoginItemSettings().openAtLogin; });
app.whenReady().then(async () => {
  app.setAppUserModelId?.('dev.codaly.app');
  await startServer();
  const icon = nativeImage.createFromPath(path.join(__dirname, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  tray = new Tray(icon); tray.on('click', () => { if (process.platform !== 'darwin') showWindow(); });
  refreshTray(); setInterval(refreshTray, 5000);
  showWindow();
  setTimeout(checkUpdate, 15000); setInterval(checkUpdate, 6 * 3600e3);
  app.on('activate', showWindow);
});
app.on('before-quit', () => { quitting = true; if (server) server.kill('SIGTERM'); });
app.on('window-all-closed', () => {}); // keep running in the menu bar
