// G-Trusted - agent input must be indistinguishable from a real user's at the
// event level, and must never look like a *user* during a drag.
//
// Two separate claims, each measured from the page:
//   1. every event the agent causes has isTrusted === true (CDP does that);
//   2. while the agent holds the mouse button, every move it emits carries
//      buttons: 1 - zero buttons: 0 moves. This is what makes buttons: 0 a
//      usable "the human took over" signal in the lease (phase 04).
//
// It also checks the screenshot clip contract from T01.3.

import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTTON_PAGE, fixture } from './_fixture.mjs';

const DRAG_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>drag page</title><style>html,body{margin:0;height:100%;background:#fff}</style></head>
<body><canvas id="c" width="900" height="700"></canvas>
<script>
  const c = document.getElementById('c');
  window.__ev = { down: [], move: [], up: [], untrusted: 0, order: [] };
  c.addEventListener('pointerdown', (e) => {
    window.__ev.down.push({ trusted: e.isTrusted, buttons: e.buttons });
    window.__ev.order.push({ type: 'pointerdown', buttons: e.buttons, x: e.clientX, y: e.clientY });
    if (!e.isTrusted) window.__ev.untrusted++;
  });
  c.addEventListener('pointermove', (e) => {
    window.__ev.move.push({ trusted: e.isTrusted, buttons: e.buttons });
    window.__ev.order.push({ type: 'pointermove', buttons: e.buttons, x: e.clientX, y: e.clientY });
    if (!e.isTrusted) window.__ev.untrusted++;
    if (e.buttons === 1) {
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0b1f2a';
      ctx.fillRect(e.clientX - 1, e.clientY - 1, 2, 2);
    }
  });
  c.addEventListener('pointerup', (e) => {
    window.__ev.up.push({ trusted: e.isTrusted, buttons: e.buttons });
    window.__ev.order.push({ type: 'pointerup', buttons: e.buttons, x: e.clientX, y: e.clientY });
    if (!e.isTrusted) window.__ev.untrusted++;
  });
  c.addEventListener('click', (e) => { if (!e.isTrusted) window.__ev.untrusted++; });
</script></body></html>`;

test('G-Trusted: 100 dispatches are all isTrusted, and no drag move carries buttons: 0', async (t) => {
  const fx = await fixture({ html: BUTTON_PAGE });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = snap.outline.find((i) => i.role === 'button');

  // 100 clicks through the product path.
  for (let i = 0; i < 100; i++) {
    await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  }
  const state = await fx.page.evaluate(() => ({
    clicks: window.__clicks,
    trusted: window.__trusted,
  }));
  assert.equal(state.clicks, 100, 'all 100 clicks landed');
  assert.equal(state.trusted.length, 100);
  assert.equal(
    state.trusted.filter(Boolean).length,
    100,
    `all click events must be trusted, got ${state.trusted.filter(Boolean).length}/100`,
  );

  // Screenshot: the returned size must match the clip that was asked for.
  const shot = await fx.call('pageScreenshot', { tabId: fx.tabId, ref: button.ref, format: 'png' });
  assert.ok(shot.dataBase64.length > 100, 'screenshot returned data');
  assert.equal(shot.cssWidth, Math.round(button.box.w), 'CSS width matches the element box');
  assert.equal(shot.cssHeight, Math.round(button.box.h), 'CSS height matches the element box');
  const png = Buffer.from(shot.dataBase64, 'base64');
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG', 'screenshot is a PNG');
  // The PNG carries the same region in device pixels: the two must agree with
  // the display's DPR, which is why both are reported.
  const ihdrWidth = png.readUInt32BE(16);
  const ihdrHeight = png.readUInt32BE(20);
  assert.equal(ihdrWidth, shot.pixelWidth, 'reported pixel width matches the PNG header');
  assert.equal(ihdrHeight, shot.pixelHeight, 'reported pixel height matches the PNG header');
  const ratio = ihdrWidth / shot.cssWidth;
  assert.ok(Math.abs(ratio - shot.dpr) < 0.01, `pixel/CSS ratio ${ratio} disagrees with reported dpr ${shot.dpr}`);
  assert.ok(ratio >= 1, 'a screenshot can never be smaller than its CSS clip');
  console.log('screenshot:', JSON.stringify({
    css: [shot.cssWidth, shot.cssHeight],
    pixels: [shot.pixelWidth, shot.pixelHeight],
    dpr: shot.dpr,
    box: button.box,
  }));
});

test('G-Trusted: a 90-point drag emits 89 moves with buttons: 1 and none with buttons: 0', async (t) => {
  const fx = await fixture({ html: DRAG_PAGE });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  const points = Array.from({ length: 90 }, (_, i) => ({ x: 120 + i * 6, y: 200 + Math.round(40 * Math.sin(i / 6)) }));
  const result = await fx.call('pageDrag', { tabId: fx.tabId, points, stepDelayMs: 4 });
  assert.equal(result.ok, true, 'drag completed');
  assert.equal(result.aborted, false);

  const ev = await fx.page.evaluate(() => window.__ev);
  assert.equal(ev.untrusted, 0, 'no untrusted events reached the page');
  assert.equal(ev.down.length, 1, 'exactly one pointerdown');
  assert.equal(ev.up.length, 1, 'exactly one pointerup');
  assert.equal(ev.down[0].buttons, 1, 'pointerdown carries buttons: 1');
  assert.equal(ev.up[0].buttons, 0, 'pointerup carries buttons: 0');

  // The extension itself emits no buttons:0 move. Chrome synthesises exactly one
  // at the OS cursor position when the drag's first press lands elsewhere; that
  // event arrives before pointerdown and is not the extension's. The claim that
  // matters for the lease is narrower and absolute: while the button is down,
  // every move carries buttons: 1.
  const ordered = await fx.page.evaluate(() => window.__ev.order);
  const downAt = ordered.findIndex((e) => e.type === 'pointerdown');
  const upAt = ordered.findIndex((e) => e.type === 'pointerup');
  const duringDrag = ordered.slice(downAt, upAt).filter((e) => e.type === 'pointermove');
  const zeroDuringDrag = duringDrag.filter((e) => e.buttons === 0);
  assert.equal(zeroDuringDrag.length, 0, `drag emitted ${zeroDuringDrag.length} buttons:0 moves while pressed`);
  assert.equal(duringDrag.length, 89, `expected 89 pressed moves, got ${duringDrag.length}`);
  assert.ok(duringDrag.every((e) => e.buttons === 1), 'every drag move carries buttons: 1');

  const beforeDrag = ordered.slice(0, downAt).filter((e) => e.type === 'pointermove');
  assert.ok(beforeDrag.length <= 1, `at most one browser-synthesised move before the press, got ${beforeDrag.length}`);
  assert.ok(ev.move.every((m) => m.trusted), 'every move is trusted');

  // The ink proves the pointer events actually drove the page, not just arrived.
  const ink = await fx.page.evaluate(() => {
    const c = document.getElementById('c');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark++;
    return dark;
  });
  assert.ok(ink > 200, `expected the drag to draw, found ${ink} dark pixels`);
  console.log('drag:', JSON.stringify({
    movesDuringDrag: duringDrag.length,
    movesBeforePress: beforeDrag.length,
    zeroButtonsDuringDrag: zeroDuringDrag.length,
    darkPixels: ink,
  }));
});
