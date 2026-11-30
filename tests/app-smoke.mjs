// Launches the real desktop app (Electron) with a throwaway data folder, checks the window and the
// background server, then quits. On Linux run under xvfb-run.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { check, finish, OUT, ROOT } from './lib.mjs';
const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-app-'));
const app = await _electron.launch({ executablePath: require('electron'), args: [ROOT], env: { ...process.env, RELAY_APP_HOME: home } });
try {
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded'); await win.waitForTimeout(3500);
  const url = win.url();
  check('app window loads the dashboard from its own background server', /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url) && (await win.title()) === 'Codaly', url);
  check('dashboard knows it is inside the desktop app', await win.evaluate(() => !!window.relayDesktop?.isDesktop));
  check('data kept in the app folder, not the source folder', fs.existsSync(path.join(home, 'data', 'relay.db')) && fs.existsSync(path.join(home, 'codaly.log')));
  const sys = await win.evaluate(async () => (await fetch('/api/system?fresh=1')).json());
  check('app finds Claude Code and Docker', sys.claude.installed && sys.docker.running && sys.desktop === true, JSON.stringify({ claude: sys.claude.installed, docker: sys.docker.running, desktop: sys.desktop }));
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('relay-update', { detail: { version: '9.9.9', url: 'https://example.com/Codaly.dmg' } })));
  await win.waitForTimeout(300);
  check('update notice shows a Download button', /Codaly 9\.9\.9 is available/.test(await win.textContent('#update-bar')));
  await win.screenshot({ path: `${OUT}/app-window.png` });
  const port = new URL(url).port;
  await app.evaluate(({ app }) => app.quit());
  await new Promise((r) => setTimeout(r, 2500));
  let alive = true; try { await fetch(`http://127.0.0.1:${port}/api/state`); } catch { alive = false; }
  check('quitting the app stops its background server', !alive);
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); try { await app.close(); } catch {} }
fs.rmSync(home, { recursive: true, force: true });
finish();
