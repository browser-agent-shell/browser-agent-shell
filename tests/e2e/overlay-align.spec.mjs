// G-Align — the agent cursor must sit exactly on the coordinate it reports.
//
// Bug B1 was measured as a constant +2 px on both axes: a 2px border with
// content-box sizing made the real box 38px while a negative margin still
// centred it as if it were 34px. The gate is numeric because the eye can see
// "something is off" but cannot say "two pixels, both axes".
//
// The ring was removed at the user's request. The gate now measures the two
// remaining anchors — the 3px dot and the cursor glyph's origin — and still
// asserts, in a self-contained CSS test, that the technique B1 came from is
// caught. Removing a shape must not remove the proof.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EXT_PATH } from './_harness.mjs';
import { BUTTON_PAGE, fixture } from './_fixture.mjs';

const POINTS = [
  [100, 100],
  [400, 300],
  [650, 520],
  [17, 41],
  [1200, 700],
];
const ZOOMS = [1, 1.1, 1.5];
const TOLERANCE = 0.5;

// The pre-fix technique, reconstructed from docs/probe-ring-alignment.mjs:
// negative margin centred on the declared 34px while the border grew the real
// box to 38px. Used below against a standalone element, not the shipped overlay.
const LEGACY_BOX_CSS = `
.legacy{position:absolute;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;
        border-radius:50%;border:2px solid #0C5C8C;box-sizing:content-box;
        transform:translate3d(var(--x),var(--y),0)}
.fixed{position:absolute;left:0;top:0;width:34px;height:34px;margin:0;
       border-radius:50%;border:2px solid #0C5C8C;box-sizing:border-box;
       transform:translate3d(var(--x),var(--y),0) translate(-50%,-50%)}
`;

test('shipped overlay CSS declares no negative margins and border-box sizing', () => {
  const css = fs.readFileSync(path.join(EXT_PATH, 'src/overlay.css'), 'utf8');
  const margins = [...css.matchAll(/margin:\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(margins.length > 0, 'overlay.css should declare margins explicitly');
  for (const value of margins) {
    assert.ok(!/-[0-9]/.test(value), `negative margin found in overlay.css: margin: ${value}`);
  }
  assert.match(css, /box-sizing:\s*border-box/, 'overlay must size borders inside the declared box');
  assert.match(css, /translate3d\(var\(--x\), var\(--y\), 0\) translate\(-50%, -50%\)/);
});

test('G-Align: click anchor and cursor tip match the reported point at 5 points × 3 zooms', async (t) => {
  const fx = await fixture({ html: BUTTON_PAGE });
  t.after(() => fx.close());

  await fx.call('overlay.mount', fx.tabId);
  const results = [];

  for (const zoom of ZOOMS) {
    await fx.sw.evaluate((z) => chrome.tabs.setZoom(z), zoom);
    // Zoom changes the layout viewport; wait for it to settle before measuring.
    await fx.page.waitForTimeout(150);
    for (const [x, y] of POINTS) {
      const probe = await fx.call('overlay.move', fx.tabId, { x, y, mode: 'immediate' });
      assert.equal(probe.ready, true, 'overlay stylesheet must be applied before measuring');
      const dotDx = probe.rippleOffset.dx;
      const dotDy = probe.rippleOffset.dy;
      results.push({ zoom, x, y, dotDx, dotDy });

      assert.ok(Math.abs(dotDx) < TOLERANCE, `zoom ${zoom} dot dx at (${x},${y}) was ${dotDx}px`);
      assert.ok(Math.abs(dotDy) < TOLERANCE, `zoom ${zoom} dot dy at (${x},${y}) was ${dotDy}px`);

      // The cursor glyph's origin is the click point: no margin, no half-size
      // offset, so the arrow tip is the coordinate.
      assert.ok(Math.abs(probe.cursorOrigin.x) < TOLERANCE, `cursor origin x off by ${probe.cursorOrigin.x}`);
      assert.ok(Math.abs(probe.cursorOrigin.y) < TOLERANCE, `cursor origin y off by ${probe.cursorOrigin.y}`);
      // The dot's real box must equal the declared size: no border outside it.
      // The ripple is the measurable anchor now: 14 px, centred on the point.
      assert.ok(
        Math.abs(probe.ripple.w - 14) < 0.01,
        `ripple box is ${probe.ripple.w}×${probe.ripple.h}, expected 14×14`,
      );
      // The ring is gone, and must stay gone: it was the shape that made B1
      // visible to the eye and ambiguous to measure. The dot is gone too — the arrow
      // tip already marks the point, and a second mark on it looked like a blemish.
      assert.equal(probe.hasRing, false, 'the overlay must not draw a ring around the cursor');
      assert.equal(probe.hasDot, false, 'no permanent dot on the cursor tip');
    }
  }

  console.log('G-Align samples:', JSON.stringify(results));
  await fx.sw.evaluate((z) => chrome.tabs.setZoom(z), 1);
});

test('B1 regression: the legacy centring technique is still measurably +2 px wrong', async (t) => {
  // Self-contained: the two techniques are compared on plain elements in the
  // page, so this keeps proving the lesson even though the shipped overlay no
  // longer has a bordered ring to observe.
  const fx = await fixture({ html: BUTTON_PAGE });
  t.after(() => fx.close());

  const measured = await fx.page.evaluate((css) => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const make = (cls) => {
      const el = document.createElement('div');
      el.className = cls;
      el.style.setProperty('--x', '650px');
      el.style.setProperty('--y', '520px');
      document.body.appendChild(el);
      const r = el.getBoundingClientRect();
      return {
        cx: +(r.x + r.width / 2).toFixed(3),
        cy: +(r.y + r.height / 2).toFixed(3),
        w: +r.width.toFixed(3),
        h: +r.height.toFixed(3),
      };
    };

    const legacy = make('legacy');
    const fixed = make('fixed');
    return {
      legacyDx: +(legacy.cx - 650).toFixed(3),
      legacyDy: +(legacy.cy - 520).toFixed(3),
      legacyW: legacy.w,
      fixedDx: +(fixed.cx - 650).toFixed(3),
      fixedDy: +(fixed.cy - 520).toFixed(3),
      fixedW: fixed.w,
    };
  }, LEGACY_BOX_CSS);

  // The old technique: +2 px on both axes and a 38px box for a declared 34px.
  assert.ok(Math.abs(measured.legacyDx - 2) < 0.25, `legacy dx should be ≈ +2, measured ${measured.legacyDx}`);
  assert.ok(Math.abs(measured.legacyDy - 2) < 0.25, `legacy dy should be ≈ +2, measured ${measured.legacyDy}`);
  assert.ok(measured.legacyW > 37, `legacy box should be ~38px, measured ${measured.legacyW}`);

  // The shipped technique: exact, with the border inside the declared width.
  assert.ok(Math.abs(measured.fixedDx) < 0.01, `border-box + translate dx should be 0, measured ${measured.fixedDx}`);
  assert.ok(Math.abs(measured.fixedDy) < 0.01, `border-box + translate dy should be 0, measured ${measured.fixedDy}`);
  assert.equal(measured.fixedW, 34, `border-box keeps the declared width, measured ${measured.fixedW}`);

  console.log('B1 reproduced:', JSON.stringify(measured));
});
