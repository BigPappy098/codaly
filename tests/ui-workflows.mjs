import { api, state, sleep, waitFor, check, finish, launch, db as openDb, docker, chromium as getChromium, OUT, BASE } from './lib.mjs';
const out = OUT + '/';
const errors = [];
const browser = await launch();
let newWf = null, tplId = null;
try {
  const d = await browser.newPage({ viewport: { width: 1440, height: 900 } }); d.on('pageerror', (e) => errors.push('desktop: ' + e.message));
  await d.goto(BASE + '/?wf=main'); await d.waitForTimeout(1500);
  check('tabs bar shows Main', (await d.textContent('#wftabs')).includes('Main'));
  // create from template
  await d.click('#wf-add'); await d.waitForTimeout(400);
  check('new-workflow dialog lists templates', (await d.locator('#dlg-wf [data-tpl]').count()) >= 3);
  await d.click('#dlg-wf [data-tpl="tpl-web"]'); await d.fill('#nw-name', 'UI Test Ops');
  await d.screenshot({ path: `${out}wfui-new.png` });
  await d.click('#nw-create'); await d.waitForTimeout(1800);
  let st = await state(); newWf = st.workflows.find((w) => w.name === 'UI Test Ops')?.id;
  check('workflow created from template', !!newWf && st.agents.filter((a) => a.workflow_id === newWf && !a.archived && a.kind !== 'cloud').length === 3);
  check('switched to the new tab', (await d.getAttribute('.wft.on', 'data-wf')) === newWf);
  const nodes = (await d.$$eval('#nodes .node', (els) => els.map((e) => e.dataset.id))).filter((id) => !id.startsWith('cloud-')); // a ☁ Cloud worker also joins when cloud is connected
  check('flow shows only this workflow (Chief + 2 agents)', nodes.length === 3 && nodes.some((n) => n.startsWith('chief-')), nodes.join(','));
  // bridge to Main
  await d.click(`.wft.on [data-wf-menu]`); await d.waitForTimeout(400);
  await d.selectOption('#wm-target', 'main'); await d.click('[data-wm="bridge"]'); await d.waitForTimeout(1000);
  st = await state();
  check('bridge saved (two-way)', st.bridges.some((b) => ((b.a === newWf && b.b === 'main') || (b.b === newWf && b.a === 'main')) && b.mode === 'two-way'));
  await d.keyboard.press('Escape'); await d.waitForTimeout(500);
  check('bridge node appears in this flow', await d.locator('#nodes .node.bridge[data-id="bridge:main"]').count() === 1);
  await d.screenshot({ path: `${out}wfui-bridge.png` });
  // hop across the bridge
  await d.locator('#nodes .node.bridge[data-id="bridge:main"] .card').click(); await d.waitForTimeout(900);
  check('tapping the bridge opens Main', (await d.getAttribute('.wft.on', 'data-wf')) === 'main');
  check('Main shows the bridge back', await d.locator(`#nodes .node.bridge[data-id="bridge:${newWf}"]`).count() === 1);
  check('Main flow has no agents from the other workflow', !(await d.$$eval('#nodes .node', (els) => els.map((e) => e.dataset.id))).some((id) => id === `chief-${newWf}`));
  await d.screenshot({ path: `${out}wfui-main.png` });
  // save as template
  await d.click(`.wft[data-wf="${newWf}"]`); await d.waitForTimeout(700);
  await d.click(`.wft.on [data-wf-menu]`); await d.waitForTimeout(300);
  await d.fill('#wm-tname', 'UI Test Template'); await d.click('[data-wm="template"]'); await d.waitForTimeout(800);
  st = await state(); tplId = st.templates.find((t) => t.name === 'UI Test Template')?.id;
  check('saved as template', !!tplId && st.templates.find((t) => t.id === tplId).agents.length === 2);
  await d.keyboard.press('Escape');

  // mobile switcher
  const m = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); m.on('pageerror', (e) => errors.push('mobile: ' + e.message));
  await m.goto(BASE + '/?wf=main&view=flow'); await m.waitForTimeout(1500);
  check('mobile: workflow switcher in header', await m.locator('#wf-switch').isVisible() && (await m.textContent('#wf-switch')).includes('Main'));
  await m.locator('#wf-switch').tap(); await m.waitForTimeout(500);
  await m.screenshot({ path: `${out}wfui-m-picker.png` });
  await m.locator(`[data-pick-wf="${newWf}"]`).tap(); await m.waitForTimeout(900);
  check('mobile: picking a workflow switches to it', (await m.textContent('#wf-switch')).includes('UI Test Ops'));
  await m.screenshot({ path: `${out}wfui-m-flow.png` });
  const ow = await m.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check('mobile: no sideways scroll', ow <= 0);

  // delete workflow via menu
  await d.click(`.wft[data-wf="${newWf}"]`); await d.waitForTimeout(500);
  await d.click(`.wft.on [data-wf-menu]`); await d.waitForTimeout(300);
  d.once('dialog', (dl) => dl.accept());
  await d.click('[data-wm="delete"]'); await d.waitForTimeout(1500);
  st = await state();
  check('delete removes the workflow, its agents and bridges', !st.workflows.some((w) => w.id === newWf) && !st.bridges.some((b) => b.a === newWf || b.b === newWf) && !st.agents.some((a) => a.workflow_id === newWf && !a.archived));
  check('dashboard returns to Main', (await d.getAttribute('.wft.on', 'data-wf')) === 'main');
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); }
finally {
  await browser.close();
  if (newWf) await api(`/api/workflows/${newWf}`, null, 'DELETE');
  if (tplId) await api(`/api/templates/${tplId}`, null, 'DELETE');
  console.log(errors.length ? 'PAGE ERRORS:\n' + errors.join('\n') : 'no page errors');
}
finish();
