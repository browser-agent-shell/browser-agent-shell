// G-Tooltip — the overlay names the action the agent is performing.
//
// The user's question this answers: "what is it doing right now?" A cursor that
// moves says *where*; the tooltip says *what*. It must be true (matches the action
// actually dispatched), readable (never off-screen), transient (gone when the
// action is over), and inert (never swallows a click or becomes a fake button).
//
// Everything here is measured through the overlay's own probe, not by reading CSS:
// the overlay lives in a closed shadow root, so its state is only observable
// through the content script — which is also what the product does.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>tooltip</title>
<style>
  html,body{margin:0;height:100%;font:14px system-ui}
  #btn{position:absolute;left:180px;top:180px;width:150px;height:44px}
  #q{position:absolute;left:180px;top:260px;width:220px;padding:4px}
  #tall{position:absolute;left:0;top:340px;width:100%;height:3000px}
</style></head><body>
<button id="btn">Press me</button>
<input id="q" name="q" placeholder="Search">
<div id="tall"></div>
<script>
  window.__clicks = 0;
  document.getElementById('btn').addEventListener('click', () => { window.__clicks++; });
</script></body></html>`;

async function setup(t, opts = {}) {
  const fx = await fixture({ html: PAGE, viewport: { width: 900, height: 700 }, ...opts });
  await fx.call('overlay.mount', fx.tabId);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  return { fx, snap };
}

test('G-Tooltip: each action names itself on the cursor', async (t) => {
  const { fx, snap } = await setup(t);
  t.after(() => fx.close());

  const button = snap.outline.find((i) => i.role === 'button');
  const input = snap.outline.find((i) => i.tag === 'input');
  assert.ok(button && input);

  // Click — the tooltip names the element, because "Click" alone is not specific.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  let tip = (await fx.call('overlay.probe', fx.tabId)).tip;
  assert.equal(tip.shown, true, 'a tooltip is visible right after a click');
  assert.match(tip.text, /^Click "/, `click tooltip should name the element, got "${tip.text}"`);
  assert.match(tip.text, /Press me/, 'and it uses the element name from the page');

  // Type — the count, not the text: the tooltip must never echo what was typed.
  await fx.call('pageType', { tabId: fx.tabId, ref: input.ref, text: 'super-secret-input' });
  tip = (await fx.call('overlay.probe', fx.tabId)).tip;
  assert.equal(tip.shown, true);
  assert.match(tip.text, /^Type 18 chars$/, `type tooltip should be a count, got "${tip.text}"`);
  assert.doesNotMatch(tip.text, /super-secret/, 'the tooltip must never show the typed text');

  // Scroll — direction and distance.
  await fx.call('pageScroll', { tabId: fx.tabId, x: 400, y: 300, deltaY: 500 });
  tip = (await fx.call('overlay.probe', fx.tabId)).tip;
  assert.equal(tip.shown, true);
  assert.match(tip.text, /Scroll down 500px/, `scroll tooltip wrong: "${tip.text}"`);

  // Key press.
  await fx.call('pageKey', { tabId: fx.tabId, key: 'Enter' });
  tip = (await fx.call('overlay.probe', fx.tabId)).tip;
  assert.equal(tip.shown, true);
  assert.match(tip.text, /Press Enter/, `key tooltip wrong: "${tip.text}"`);

  // Drag.
  await fx.call('pageDrag', {
    tabId: fx.tabId,
    points: [{ x: 200, y: 400 }, { x: 260, y: 430 }, { x: 320, y: 460 }],
    stepDelayMs: 6,
  });
  tip = (await fx.call('overlay.probe', fx.tabId)).tip;
  assert.equal(tip.shown, true);
  assert.match(tip.text, /Drag/, `drag tooltip wrong: "${tip.text}"`);

  console.log('G-Tooltip labels:', JSON.stringify({ click: 'Click "<name>"', type: 'Type N chars' }));
});

test('G-Tooltip: it is attached to the cursor and never leaves the viewport', async (t) => {
  const { fx } = await setup(t);
  t.after(() => fx.close());

  const viewport = await fx.page.evaluate(() => ({ w: innerWidth, h: innerHeight }));

  // Middle of the page: no flip.
  let probe = await fx.call('overlay.move', fx.tabId, { x: 300, y: 300, mode: 'immediate', action: 'Click "x"' });
  assert.equal(probe.tip.flipX, false, 'no horizontal flip in the middle');
  assert.equal(probe.tip.flipY, false, 'no vertical flip in the middle');
  assert.ok(probe.tip.box.x >= 300, 'the bubble sits to the right of the point');
  assert.ok(probe.tip.box.y >= 300, 'and below it');

  // Bottom-right corner: must flip both ways and stay fully inside.
  probe = await fx.call('overlay.move', fx.tabId, {
    x: viewport.w - 8,
    y: viewport.h - 8,
    mode: 'immediate',
    action: 'Click "long label to force a flip"',
  });
  assert.equal(probe.tip.flipX, true, 'flips horizontally near the right edge');
  assert.equal(probe.tip.flipY, true, 'flips vertically near the bottom edge');
  assert.ok(probe.tip.box.x >= 0, `bubble left edge off-screen: ${probe.tip.box.x}`);
  assert.ok(probe.tip.box.y >= 0, `bubble top edge off-screen: ${probe.tip.box.y}`);
  assert.ok(
    probe.tip.box.x + probe.tip.box.w <= viewport.w,
    `bubble right edge ${probe.tip.box.x + probe.tip.box.w} past viewport ${viewport.w}`,
  );
  assert.ok(
    probe.tip.box.y + probe.tip.box.h <= viewport.h,
    `bubble bottom edge ${probe.tip.box.y + probe.tip.box.h} past viewport ${viewport.h}`,
  );

  console.log('G-Tooltip placement:', JSON.stringify({
    viewport,
    cornerBox: probe.tip.box,
    flipped: [probe.tip.flipX, probe.tip.flipY],
  }));
});

test('G-Tooltip: it fades after the action and does not linger', async (t) => {
  const { fx, snap } = await setup(t);
  t.after(() => fx.close());
  const button = snap.outline.find((i) => i.role === 'button');

  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  const shown = await fx.call('overlay.probe', fx.tabId);
  assert.equal(shown.tip.shown, true);

  // A tooltip that outlives its action is a false statement about what is
  // happening now. It must disappear on its own.
  await fx.page.waitForTimeout(1900);
  const later = await fx.call('overlay.probe', fx.tabId);
  assert.equal(later.tip.shown, false, `tooltip still shown after 1.9 s: "${later.tip.text}"`);
});

test('G-Tooltip: it never blocks a click and never becomes a fake control', async (t) => {
  const { fx, snap } = await setup(t);
  t.after(() => fx.close());
  const button = snap.outline.find((i) => i.role === 'button');

  // Click once so a tooltip is on screen, then click again at the same place:
  // the second click must land, whatever the bubble is covering.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  const withTip = await fx.call('overlay.probe', fx.tabId);
  assert.equal(withTip.tip.shown, true, 'a tooltip is present for this test to be meaningful');

  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  assert.equal(await fx.page.evaluate(() => window.__clicks), 2, 'both clicks reached the page');

  // The hit test at the button agrees: the topmost element there is the page's
  // button, not something of ours.
  const hit = await fx.page.evaluate(() => {
    const r = document.getElementById('btn').getBoundingClientRect();
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return el?.id ?? null;
  });
  assert.equal(hit, 'btn', 'the overlay is not the topmost element at the button');

  // And it must not be a focusable/interactive element in the accessibility tree.
  const aria = await fx.page.evaluate(() => {
    const host = document.getElementById('__agent_shell_overlay');
    return { ariaHidden: host?.getAttribute('aria-hidden'), shadow: host?.shadowRoot };
  });
  assert.equal(aria.ariaHidden, 'true', 'the overlay stays hidden from assistive tech');
  assert.equal(aria.shadow, null, 'and unreachable from the page');
});

test('G-Tooltip: pause hides it, because a paused agent is not acting', async (t) => {
  const { fx, snap } = await setup(t);
  t.after(() => fx.close());
  const button = snap.outline.find((i) => i.role === 'button');

  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  assert.equal((await fx.call('overlay.probe', fx.tabId)).tip.shown, true);

  await fx.call('pause', { reason: 'test' });
  await fx.page.waitForTimeout(150);
  const paused = await fx.call('overlay.probe', fx.tabId);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.tip.shown, false, `a paused agent must not show an action tooltip: "${paused.tip.text}"`);
  await fx.call('resume');
});

test('G-Cursor: before the agent moves it, the cursor sits at the centre of the viewport', async (t) => {
  // Reported from a screenshot: the cursor was parked at (0,0), the corner of the
  // browser chrome, which reads as a rendering artifact and gives the person no
  // useful anchor. The centre is inside the page and is where the eye already is.
  const { fx } = await setup(t);
  t.after(() => fx.close());

  const probe = await fx.call('overlay.probe', fx.tabId);
  const viewport = await fx.page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));

  assert.ok(
    Math.abs(probe.position.x - viewport.w / 2) <= 2,
    `cursor x ${probe.position.x} should be near the centre (${viewport.w / 2})`,
  );
  assert.ok(
    Math.abs(probe.position.y - viewport.h / 2) <= 2,
    `cursor y ${probe.position.y} should be near the centre (${viewport.h / 2})`,
  );
  assert.equal(probe.position.x === 0 && probe.position.y === 0, false, 'never parked at the origin');

  // Once the agent commands a position, the centre default stops applying.
  await fx.call('overlay.move', fx.tabId, { x: 120, y: 90, mode: 'immediate' });
  const moved = await fx.call('overlay.probe', fx.tabId);
  assert.ok(Math.abs(moved.position.x - 120) < 1, `moved x ${moved.position.x}`);
  assert.ok(Math.abs(moved.position.y - 90) < 1, `moved y ${moved.position.y}`);

  // Remounting (an SPA rebuilding the document) must not snap it back to the centre.
  await fx.call('overlay.mount', fx.tabId);
  const afterRemount = await fx.call('overlay.probe', fx.tabId);
  assert.ok(Math.abs(afterRemount.position.x - 120) < 1, 'a remount keeps the commanded position');
  console.log('G-Cursor start:', JSON.stringify({ centre: [viewport.w / 2, viewport.h / 2], moved: moved.position }));
});
