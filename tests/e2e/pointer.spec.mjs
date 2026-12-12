// G-Pointer — raw press/release, hover, and held keys, with none of them left stuck.
//
// The dangerous states are the leftovers: a mouse button the agent pressed and
// never released turns every later click by the person into a drag; a held key
// that never lifts breaks typing everywhere. So most of this gate is about what
// happens when the agent *stops*, not when it acts.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>pointer</title>
<style>html,body{margin:0;font:14px system-ui}
#box{position:absolute;left:160px;top:160px;width:320px;height:200px;background:#eef}
#hover{position:absolute;left:160px;top:400px;width:200px;height:40px}
#menu{position:absolute;left:160px;top:444px;width:200px;padding:8px;background:#0C5C8C;color:#fff;display:none}
#key{position:absolute;left:160px;top:520px;width:240px;padding:6px}
#log{position:absolute;left:520px;top:160px;font-size:11px;white-space:pre}
</style></head><body>
<div id="box"></div>
<div id="hover">Hover me</div>
<div id="menu">menu open</div>
<input id="key" placeholder="keys">
<div id="log"></div>
<script>
  window.__ev = [];
  const log = document.getElementById('log');
  const record = (line) => { window.__ev.push(line); log.textContent = window.__ev.slice(-12).join('\\n'); };
  const box = document.getElementById('box');
  box.addEventListener('pointerdown', (e) => record('down buttons=' + e.buttons + ' trusted=' + e.isTrusted));
  box.addEventListener('pointerup', (e) => record('up buttons=' + e.buttons + ' trusted=' + e.isTrusted));
  box.addEventListener('pointermove', (e) => record('move buttons=' + e.buttons));

  const hover = document.getElementById('hover');
  const menu = document.getElementById('menu');
  window.__hoverMoves = [];
  hover.addEventListener('pointermove', (e) => window.__hoverMoves.push(e.buttons));
  hover.addEventListener('mouseenter', () => { menu.style.display = 'block'; record('menu open'); });
  menu.addEventListener('mouseleave', () => { menu.style.display = 'none'; record('menu closed'); });

  const key = document.getElementById('key');
  window.__keyEvents = [];
  key.addEventListener('keydown', (e) => window.__keyEvents.push({ type: 'down', key: e.key, at: Date.now(), trusted: e.isTrusted }));
  key.addEventListener('keyup', (e) => window.__keyEvents.push({ type: 'up', key: e.key, at: Date.now(), trusted: e.isTrusted }));
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  t.after(() => fx.close());
  return { fx, snap };
}

test('G-Pointer: down then up produces one trusted press and release', async (t) => {
  const { fx, snap } = await setup(t);
  const box = snap.outline.find((i) => i.name === '' && i.tag === 'div' && i.box.w === 320);
  const target = box ?? { ref: null };

  const point = { x: 300, y: 250 };
  await fx.call('pageMouseDown', { tabId: fx.tabId, ...point });
  const afterDown = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  // The press glides the cursor there, so the *target* is exact immediately and
  // the drawn position catches up.
  assert.ok(Math.abs(afterDown.target.x - point.x) < 0.5, `cursor target x ${afterDown.target.x}`);
  assert.ok(Math.abs(afterDown.target.y - point.y) < 0.5, `cursor target y ${afterDown.target.y}`);
  assert.equal(afterDown.mode, 'glide');

  await fx.call('pageMouseUp', { tabId: fx.tabId, ...point });
  const ev = await fx.page.evaluate(() => window.__ev);
  const blob = ev.join('\n');
  assert.match(blob, /down buttons=1 trusted=true/, `expected a trusted press, got:\n${blob}`);
  assert.match(blob, /up buttons=0 trusted=true/, `expected a trusted release, got:\n${blob}`);
  console.log('G-Pointer down/up:', JSON.stringify(ev.slice(0, 4)));
});

test('G-Pointer: a press is released before any other action runs, and logged', async (t) => {
  const { fx } = await setup(t);

  await fx.call('pageMouseDown', { tabId: fx.tabId, x: 300, y: 250 });
  // Deliberately NOT a release: an unrelated action follows. Coordinates rather
  // than a ref, because a plain text element is not an interactive ref — which is
  // itself a documented limit of the snapshot.
  await fx.call('pageClick', { tabId: fx.tabId, x: 300, y: 250 });

  const ev = await fx.page.evaluate(() => window.__ev);
  const blob = ev.join('\n');
  assert.match(blob, /up buttons=0/, `the orphaned press must be released first, got:\n${blob}`);

  const log = await fx.call('log');
  const orphan = log.find((e) => e.step === 'orphan-press');
  assert.ok(orphan, 'the orphan release is recorded');
  assert.match(orphan.reason, /before page_click/, `reason should name the next action, got ${orphan.reason}`);

  // And the state is clean afterwards.
  const pos = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  assert.ok(Number.isFinite(pos.x));
});

test('G-Pointer: hover in steps opens a hover-only menu', async (t) => {
  const { fx } = await setup(t);

  assert.equal(await fx.page.evaluate(() => getComputedStyle(document.getElementById('menu')).display), 'none');

  await fx.call('pageMouseMove', { tabId: fx.tabId, x: 250, y: 420, steps: 20, durationMs: 120 });
  await fx.page.waitForTimeout(150);

  assert.equal(
    await fx.page.evaluate(() => getComputedStyle(document.getElementById('menu')).display),
    'block',
    'the menu opened on hover',
  );
  const moves = await fx.page.evaluate(() => window.__hoverMoves);
  assert.ok(moves.length >= 10, `expected several interpolated moves over the element, got ${moves.length}`);
  assert.ok(
    moves.every((b) => b === 0),
    'hover moves must carry buttons: 0',
  );
});

test('G-Pointer: hold_key releases the key, even when the hold is long', async (t) => {
  const { fx, snap } = await setup(t);
  const input = snap.outline.find((i) => i.tag === 'input');

  await fx.call('pageClick', { tabId: fx.tabId, ref: input.ref });
  await fx.call('pageHoldKey', { tabId: fx.tabId, key: 'a', durationMs: 300 });
  await fx.page.waitForTimeout(120);

  const events = await fx.page.evaluate(() => window.__keyEvents);
  const downs = events.filter((e) => e.type === 'down');
  const ups = events.filter((e) => e.type === 'up');
  assert.ok(downs.length >= 1, `expected a keydown, got ${JSON.stringify(events)}`);
  assert.equal(ups.length, downs.length, 'every keydown must be matched by a keyup');
  const held = ups.at(-1).at - downs.at(-1).at;
  assert.ok(held >= 200, `the key was held for ${held} ms, expected ~300`);
  assert.ok(events.every((e) => e.trusted), 'the key events are trusted');
  console.log('G-Pointer hold:', JSON.stringify({ heldMs: held }));
});

test('G-Pointer: cursor_position reports what the overlay actually shows', async (t) => {
  const { fx } = await setup(t);

  await fx.call('overlay.move', fx.tabId, { x: 420, y: 310, mode: 'immediate' });
  const pos = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  assert.ok(Math.abs(pos.x - 420) < 0.5, `x was ${pos.x}`);
  assert.ok(Math.abs(pos.y - 310) < 0.5, `y was ${pos.y}`);
  assert.equal(pos.mode, 'immediate');
  assert.equal(pos.tabId, fx.tabId);
});
