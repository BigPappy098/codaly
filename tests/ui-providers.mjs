// Click through Settings → AI providers (desktop + phone) against tests/mock-gateway.mjs. No AI usage.
import { api, state, check, finish, launch, OUT, BASE, db as openDb, sandbox } from './lib.mjs';
const SB = await sandbox();
const d = openDb(); const backup = ['providers', 'provider_secrets'].map((k) => [k, d.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v]);
const browser = await launch(); const errors = [];
try {
  for (const [w, h, tag, mobile] of [[1440, 900, 'desk', false], [390, 844, 'phone', true]]) {
    const p = await browser.newPage({ viewport: { width: w, height: h }, ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
    const click = (sel) => (mobile ? p.locator(sel).first().tap() : p.locator(sel).first().click());
    await p.goto(`${BASE}/?wf=${SB.wf}`); await p.waitForTimeout(1200);
    await click('#open-settings'); await p.waitForTimeout(400);
    check(`${tag}: AI providers section shows Claude, OpenRouter, Local`, /Claude[\s\S]*OpenRouter[\s\S]*Local models/.test(await p.textContent('#providers-section')));
    await p.locator('#pv-loc-on').check();
    await click('.seg[data-name="prov-localkind"] [data-v="custom"]');
    await p.fill('#pv-loc-url', 'http://127.0.0.1:4798'); await p.fill('#pv-loc-ctx', '32000');
    await click('[data-pv="load-local"]'); await p.waitForTimeout(1200);
    check(`${tag}: Find models lists the server's models`, await p.locator('[data-pv-pick="local"][value="mock-model"]').count() === 1);
    await p.locator('[data-pv-pick="local"][value="mock-model"]').check();
    await p.locator('[data-pv-model="local|mock-model"] [data-pv-use]').selectOption('limited');
    await p.locator('[data-pv-model="local|mock-model"] [data-pv-note]').fill('only for quick summaries');
    await click('[data-pv="save-local"]'); await p.waitForTimeout(800);
    check(`${tag}: saved`, /Local models saved/.test(await p.textContent('#pv-status')));
    const cm = (await state()).catalog.find((m) => m.id === 'local:mock-model');
    check(`${tag}: limit + note saved for the Chief`, cm?.use === 'limited' && cm.userNote === 'only for quick summaries', JSON.stringify(cm));
    await p.waitForTimeout(500);
    await click('[data-pv="test"][data-model="local:mock-model"]');
    await p.waitForFunction(() => /works|✕/.test(document.querySelector('#pv-status')?.textContent || ''), null, { timeout: 60000 }).catch(() => {});
    check(`${tag}: Test shows the model works`, /works: replied "MOCK-GATEWAY-OK/.test(await p.textContent('#pv-status')), await p.textContent('#pv-status'));
    await p.screenshot({ path: `${OUT}/providers-${tag}.png` });
    await click('#settings [data-close]'); await p.waitForTimeout(400);
    if (mobile) { await p.locator('#tabbar [data-view="chat"]').tap(); await p.waitForTimeout(300); }
    await click('#model-pill'); await p.waitForTimeout(300);
    check(`${tag}: model menu groups Claude and Local, shows the limit`, /Claude[\s\S]*Local models[\s\S]*mock-model[\s\S]*limited/.test(await p.textContent('#model-menu')));
    await p.keyboard.press('Escape'); await p.close();
    // reset for the next pass
    const w2 = openDb(); for (const [k, v] of backup) { if (v) w2.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v); else w2.prepare('DELETE FROM kv WHERE k=?').run(k); }
  }
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  await browser.close();
  const w = openDb(); for (const [k, v] of backup) { if (v) w.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v); else w.prepare('DELETE FROM kv WHERE k=?').run(k); }
  await SB.cleanup();
  check('no page errors', !errors.length, errors.join(' | '));
}
finish();
