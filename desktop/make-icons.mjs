// Renders the app and tray icons from SVG with the test browser (run: node desktop/make-icons.mjs).
import { launch } from '../tests/lib.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const DIR = path.dirname(fileURLToPath(import.meta.url));
const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#141a33"/><stop offset="1" stop-color="#05060a"/></linearGradient>
  <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#c4ff4d"/><stop offset="1" stop-color="#38e0ff"/></linearGradient>
  <radialGradient id="glow" cx=".5" cy=".3" r=".6"><stop offset="0" stop-color="#c4ff4d" stop-opacity=".28"/><stop offset="1" stop-color="#c4ff4d" stop-opacity="0"/></radialGradient></defs>
  <rect x="100" y="100" width="824" height="824" rx="190" fill="url(#bg)"/><rect x="100" y="100" width="824" height="824" rx="190" fill="url(#glow)"/>
  <rect x="100" y="100" width="824" height="824" rx="190" fill="none" stroke="#ffffff" stroke-opacity=".08" stroke-width="6"/>
  <path d="M512 330 L340 640 M512 330 L684 640 M340 640 H684" stroke="url(#lg)" stroke-width="30" fill="none" stroke-linecap="round" opacity=".6"/>
  <circle cx="512" cy="320" r="78" fill="#c4ff4d"/><circle cx="335" cy="650" r="64" fill="#8b6bff"/><circle cx="689" cy="650" r="64" fill="#38e0ff"/></svg>`;
const trayIcon = (color) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <path d="M16 8.5 L8.5 23 M16 8.5 L23.5 23 M8.5 23 H23.5" stroke="${color}" stroke-width="2.2" fill="none" stroke-linecap="round" opacity=".7"/>
  <circle cx="16" cy="8" r="4.2" fill="${color}"/><circle cx="8" cy="23.5" r="3.6" fill="${color}"/><circle cx="24" cy="23.5" r="3.6" fill="${color}"/></svg>`;
const b = await launch();
async function render(svg, size, out) {
  const p = await b.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await p.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await p.screenshot({ path: out, omitBackground: true }); await p.close();
}
await render(appIcon, 1024, path.join(DIR, '..', 'build', 'icon.png'));
await render(trayIcon('#000000'), 16, path.join(DIR, 'trayTemplate.png'));
await render(trayIcon('#000000'), 32, path.join(DIR, 'trayTemplate@2x.png'));
await render(trayIcon('#c4ff4d'), 32, path.join(DIR, 'tray.png'));
await b.close();
console.log('icons written');
