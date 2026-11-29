// Phone performance check: loads each workflow's Chief chat on a phone-sized page with the CPU slowed 4x
// (roughly a phone), then types a sentence. Reports the worst main-thread stalls.
import { launch, state, BASE } from './lib.mjs';
const browser = await launch();
const st = await state();
const results = [];
for (const w of st.workflows) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await p.addInitScript(() => {
    window.__stalls = []; let last = performance.now();
    setInterval(() => { const n = performance.now(), gap = n - last - 100; last = n; if (gap > 200) window.__stalls.push(Math.round(gap)); }, 100);
  });
  if (process.env.NOFX) await p.addInitScript(() => { const st = document.createElement('style'); st.textContent = '.bg{display:none!important} *{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}'; document.addEventListener('DOMContentLoaded', () => document.head.appendChild(st)); });
  if (process.env.NOAUTOSIZE) await p.addInitScript(() => { document.addEventListener('DOMContentLoaded', () => { const m = document.getElementById('msg'); m.addEventListener('input', (e) => e.stopImmediatePropagation(), true); }); });
  const t0 = Date.now();
  await p.goto(`${BASE}/?wf=${w.id}&view=chat`, { waitUntil: 'load' });
  await p.waitForTimeout(5000);
  const loadStalls = await p.evaluate(() => window.__stalls.splice(0));
  await p.locator('#msg').tap();
  const tType = Date.now();
  await p.locator('#msg').pressSequentially('Testing how smooth typing feels on a phone right now', { delay: 40 });
  const typeMs = Date.now() - tType;
  await p.waitForTimeout(800);
  const typeStalls = await p.evaluate(() => window.__stalls.splice(0));
  const counts = await p.evaluate(() => ({ events: document.querySelectorAll('#feed > *').length, iframes: document.querySelectorAll('#feed iframe').length, imgs: document.querySelectorAll('#feed img').length }));
  results.push({ wf: w.name, loadWorst: Math.max(0, ...loadStalls), loadTotal: loadStalls.reduce((a, b) => a + b, 0), typeWorst: Math.max(0, ...typeStalls), typeMs, ...counts });
  await ctx.close();
}
await browser.close();
for (const r of results) console.log(`${r.wf.padEnd(16)} load: worst stall ${String(r.loadWorst).padStart(5)}ms (total ${r.loadTotal}ms) · typing: worst ${String(r.typeWorst).padStart(4)}ms, 52 chars took ${r.typeMs}ms · feed items ${r.events}, iframes ${r.iframes}, images ${r.imgs}`);
