// G-Click — the overlay must never eat a click.
//
// The overlay covers the whole viewport with a 3px frame and a badge; if any of
// it captured pointer events the product would break every page it touches. The
// gate is a page-side counter: exactly one click per dispatched click, with the
// agent cursor sitting on the button.

import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTTON_PAGE, centerOf, fixture, pageState } from './_fixture.mjs';

test('G-Click: page counter increases once per agent click with the overlay present', async (t) => {
  const fx = await fixture({ html: BUTTON_PAGE });
  t.after(() => fx.close());

  const mount = await fx.call('overlay.mount', fx.tabId);
  assert.equal(mount.ready, true, 'overlay mounted');
  assert.equal(mount.host.pointerEvents, 'none', 'host must not receive pointer events');

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = snap.outline.find((item) => item.role === 'button');
  assert.ok(button, 'snapshot sees the button');
  const center = await centerOf(fx.page, '#btn');

  // Click 1: by ref, cursor parked on the button.
  await fx.call('overlay.move', fx.tabId, { x: center.x, y: center.y, mode: 'immediate' });
  const first = await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  assert.equal(first.ok, true);
  let state = await pageState(fx.page);
  assert.equal(state.clicks, 1, 'exactly one click reached the page');
  assert.deepEqual(state.trusted, [true], 'the page saw a trusted click');

  // Click 2: by coordinate, with the cursor sitting at that same point — the
  // hardest case for click-through.
  await fx.call('pageClick', { tabId: fx.tabId, x: center.x, y: center.y });
  state = await pageState(fx.page);
  assert.equal(state.clicks, 2, 'counter increments once per click, not per dispatch');
  assert.equal(state.trusted.length, 2);
  assert.ok(state.trusted.every(Boolean), 'all clicks trusted');

  // The overlay is still the topmost thing at that point, and still transparent
  // to input. Read the page's own hit test.
  const hit = await fx.page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return { id: el?.id ?? null, tag: el?.tagName ?? null };
  }, center);
  assert.equal(hit.id, 'btn', `elementFromPoint at the cursor should be the button, got ${hit.id}`);

  // Click 3: hover-only move over the overlay frame border area.
  await fx.call('pageClick', { tabId: fx.tabId, x: 5, y: 5 });
  state = await pageState(fx.page);
  assert.equal(state.clicks, 2, 'clicking the frame area must not hit the button');
});
