// Click through the cloud-worker setup wizard (desktop + phone) against tests/mock-routine-api.mjs.
// Codaly must run with RELAY_CLOUD_API=http://127.0.0.1:4799. No AI usage.
import { backupCloudSettings, api, state, check, finish, launch, OUT, BASE } from './lib.mjs';
const before = (await state()).cloud;
const restoreCloud = backupCloudSettings();
const browser = await launch();
const errors = [];
try {
  for (const [w, h, tag, mobile] of [[1440, 900, 'desk', false], [390, 844, 'phone', true]]) {
    if ((await state()).cloud?.enabled) await api('/api/cloud/config', null, 'DELETE');
    const p = await browser.newPage({ viewport: { width: w, height: h }, ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
    const click = (sel) => (mobile ? p.locator(sel).first().tap() : p.locator(sel).first().click());
    await p.goto(BASE + '/?wf=main'); await p.waitForTimeout(1200);
    await click('#open-settings'); await p.waitForTimeout(400);
    check(`${tag}: settings shows Cloud workers as optional`, /Cloud workers\s*optional/.test(await p.textContent('#cloud-section')));
    await click('[data-act="cloud-wizard"]'); await p.waitForTimeout(400);
    const intro = await p.textContent('#dlg-wf-body');
    check(`${tag}: wizard says it's optional and which plans`, /optional/i.test(intro) && /Pro, Max, Ultra, Team or Enterprise/.test(intro));
    await p.screenshot({ path: `${OUT}/wizard-${tag}-0.png` });
    await click('[data-wz="next"]'); await p.waitForTimeout(600);
    await p.fill('#wz-url', 'http://127.0.0.1:4790'); await click('[data-wz="check"]'); await p.waitForTimeout(1200);
    check(`${tag}: inbox check goes green`, (await p.textContent('.wz-status')).includes('answers at this address'));
    await p.screenshot({ path: `${OUT}/wizard-${tag}-1.png` });
    await click('[data-wz="next"]'); await p.waitForTimeout(300);
    const steps = await p.textContent('#dlg-wf-body');
    check(`${tag}: routine steps include prompt, Full network, no connectors, API token`, /Codaly cloud worker/.test(steps) && /Full/.test(steps) && /Connectors: remove them all/.test(steps) && /no environment variables or secrets/.test(steps) && /The token appears once it/.test(steps) && /Sonnet/.test(steps) && /from <b>Schedule<\/b> to|from Schedule to/.test(steps) && /Don't leave it on/.test(steps));
    await p.screenshot({ path: `${OUT}/wizard-${tag}-2.png` });
    await click('[data-wz="next"]'); await p.waitForTimeout(300);
    await p.fill('#wz-routine', 'trig_nope'); await p.fill('#wz-token', 'not-a-token');
    await click('[data-wz="save"]'); await p.waitForTimeout(600);
    check(`${tag}: bad token gets a clear error`, /sk-ant-/.test(await p.textContent('#dlg-wf-body')));
    await p.fill('#wz-routine', 'https://claude.ai/code/routines/trig_01MockRoutine'); await p.fill('#wz-token', 'sk-ant-oat01-test-token');
    await click('[data-wz="save"]');
    await p.waitForFunction(() => /Connected\. The test job came back/.test(document.querySelector('#dlg-wf-body')?.textContent || ''), null, { timeout: 60000 }).catch(() => {});
    check(`${tag}: live test turns green`, /Connected\. The test job came back/.test(await p.textContent('#dlg-wf-body')));
    await p.screenshot({ path: `${OUT}/wizard-${tag}-3.png` });
    await click('#dlg-wf [data-close]'); await p.waitForTimeout(500);
    if (mobile) { await p.locator('#tabbar [data-view="flow"]').tap(); }
    await p.waitForTimeout(4000); // the temporary test worker retires itself
    check(`${tag}: no cloud worker left sitting in the flow`, await p.locator('#nodes .node .wsd.cloud').count() === 0);
    await p.screenshot({ path: `${OUT}/wizard-${tag}-flow.png` });
    await p.close();
  }
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  await browser.close();
  if (!before?.enabled) await api('/api/cloud/config', null, 'DELETE'); // removes any test workers
  await restoreCloud(); // put the real routine, token and inbox back exactly as they were
  console.log(errors.length ? 'PAGE ERRORS: ' + errors.join(' | ') : 'no page errors');
}
finish();
