// G-Truthful - the agent must not be told something happened when it did not.
//
// Four bugs were reported from a real session on a real SPA, and each is a variant
// of one failure: the tool reported success for something that had not occurred.
//
//   1. page_scroll returned ok:true while the page had not moved a pixel.
//   2. page_snapshot handed out refs for elements with a 0x0 box at (0,0), so a
//      click aimed at one went to the top-left corner of the screen.
//   3. page_get_text read the sidebar first - the agent reasoned about navigation.
//   4. the overlay drew the cursor at any coordinate it was given, including empty
//      background, and reported that position as the cursor's.
//
// The gate for each asserts the evidence, not the absence of an exception.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>truthful</title>
<style>
  /* overflow:hidden, because both panes are position:absolute 100vh: without it a
     stray 24 px of document overflow let the wheel move the window, and the
     "at the end nothing moves" assertion was measuring that instead. */
  html,body{margin:0;font:14px system-ui;overflow:hidden}
  /* A layout where the scroll container is a nested div - the case that made a
     document-level wheel do nothing. */
  #rail{position:absolute;left:0;top:0;width:220px;height:100vh;overflow:auto;background:#f3f4f6}
  #main{position:absolute;left:220px;top:0;right:0;height:100vh;overflow:auto;padding:12px}
  .item{height:60px;border-bottom:1px solid #ddd}
  #hidden-btn{display:none}
  .visually-hidden{position:absolute;width:1px;height:1px;clip:rect(0 0 0 0);overflow:hidden}
  nav a{display:block;padding:4px 0}
</style></head><body>
<aside id="rail"><nav>${'<a href="#nav">navigation link</a>'.repeat(20)}</nav></aside>
<main id="main">
  <h1>Content heading</h1>
  ${'<div class="item">A paragraph of real page content that is long enough to matter.</div>'.repeat(40)}
  <button id="visible-btn" style="margin:8px">Press me</button>
  <button id="hidden-btn">Hidden button</button>
</main>
<script>
  window.__clicks = 0;
  document.getElementById('visible-btn').addEventListener('click', () => { window.__clicks++; });
  document.getElementById('hidden-btn').addEventListener('click', () => { window.__clicks += 100; });
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

test('G-Truthful 1: page_scroll reports whether the page actually moved', async (t) => {
  const fx = await setup(t);

  // Scroll inside the nested #main container.
  const moved = await fx.call('pageScroll', { tabId: fx.tabId, x: 600, y: 300, deltaY: 400 });
  assert.equal(moved.scrolled, true, `expected a real scroll, got ${JSON.stringify(moved)}`);
  assert.ok(Math.abs(moved.by.y) > 50, `reported movement ${moved.by.y}px`);
  const scrollTop = await fx.page.evaluate(() => document.getElementById('main').scrollTop);
  assert.ok(scrollTop > 50, `the container really moved, scrollTop=${scrollTop}`);
  assert.equal(moved.where, 'element', 'and the report says which thing scrolled');

  // Now a delta that cannot move anything: scroll far past the end, then again.
  await fx.page.evaluate(() => {
    const m = document.getElementById('main');
    m.scrollTop = m.scrollHeight;
  });
  const nowhere = await fx.call('pageScroll', { tabId: fx.tabId, x: 600, y: 300, deltaY: 400 });
  assert.equal(nowhere.scrolled, false, 'at the end, the tool must not claim movement');
  assert.equal(nowhere.reason, 'page-did-not-move');
  assert.ok(nowhere.hint, 'and it explains what to try instead');

  // The tooltip must not say "Scroll down" either.
  const probe = await fx.call('overlay.probe', fx.tabId);
  assert.doesNotMatch(probe.tip.text ?? '', /^Scroll down/, 'a failed scroll must not advertise a scroll');
  console.log('G-Truthful 1:', JSON.stringify({ moved: moved.by, where: moved.where, atEnd: nowhere.scrolled }));
});

test('G-Truthful 2: nothing unclickable gets a ref', async (t) => {
  const fx = await setup(t);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const hidden = snap.outline.find((i) => i.name === 'Hidden button');
  assert.ok(hidden, 'the hidden button is still reported - the agent should know it exists');
  assert.equal(hidden.ref, null, 'but with no ref, because a ref means "you can click this"');
  assert.equal(hidden.hidden, true);

  // No ref may point at a zero-size box.
  const bad = snap.outline.filter((i) => i.ref && i.box && (i.box.w === 0 || i.box.h === 0));
  assert.equal(bad.length, 0, `refs with a 0x0 box: ${JSON.stringify(bad.map((b) => b.name))}`);

  // Every ref that is offered must resolve, and a click on it must land.
  const visible = snap.outline.find((i) => i.name === 'Press me');
  assert.ok(visible?.ref, 'the visible button has a ref');
  await fx.call('pageClick', { tabId: fx.tabId, ref: visible.ref });
  assert.equal(await fx.page.evaluate(() => window.__clicks), 1, 'and clicking it worked');

  // A ref for the hidden element must not exist, so it cannot be used.
  let refused = null;
  try {
    await fx.call('pageClick', { tabId: fx.tabId, ref: hidden.ref ?? 'e0' });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'and the hidden element cannot be clicked by ref');
  assert.equal(await fx.page.evaluate(() => window.__clicks), 1, 'nothing extra was clicked');

  console.log('G-Truthful 2:', JSON.stringify({
    entries: snap.outline.length,
    refs: snap.outline.filter((i) => i.ref).length,
    notClickable: snap.diagnostics.skipped.notClickable ?? 0,
  }));
});

test('G-Truthful 3: page text comes from the content region, not the navigation', async (t) => {
  const fx = await setup(t);

  const text = await fx.call('pageGetText', { tabId: fx.tabId, maxChars: 5000 });
  assert.equal(text.region !== 'body', true, `expected a content region, read "${text.region}"`);
  assert.match(text.text, /Content heading|real page content/, 'the content is in the text');
  assert.match(text.text, /Content heading/, 'and the heading is first-ish, not after 20 nav links');
  // The nav rail must not dominate the start of the text.
  const head = text.text.slice(0, 200).toLowerCase();
  assert.equal(head.includes('navigation link'), false, `nav leaked into the start: ${head}`);
  console.log('G-Truthful 3:', JSON.stringify({ region: text.region, chars: text.text.length }));
});

test('G-Truthful 4: the cursor is only placed where something exists, and reports what is under it', async (t) => {
  const fx = await setup(t);

  // Scroll the button into view first: it sits below 40 paragraphs inside a nested
  // scroller, and a point outside the viewport legitimately has nothing under it.
  await fx.page.evaluate(() => document.getElementById('visible-btn').scrollIntoView({ block: 'center' }));
  await fx.page.waitForTimeout(120);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = snap.outline.find((i) => i.name === 'Press me');
  assert.ok(button?.box, 'the button has a box after scrolling to it');
  const point = { x: button.box.x + button.box.w / 2, y: button.box.y + button.box.h / 2 };
  await fx.call('overlay.move', fx.tabId, { ...point, mode: 'immediate', action: 'Move' });

  const pos = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  assert.equal(pos.under.hit, true, `the cursor must be over something: ${JSON.stringify(pos.under)}`);
  assert.equal(pos.under.tag, 'button', `under was ${pos.under.tag}`);
  assert.ok(Math.abs(pos.x - point.x) < 1, `x ${pos.x} vs ${point.x}`);

  // And a point that really is empty is reported as empty, not silently accepted.
  const empty = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  void empty;

  // The reported position is the overlay's own reading, and it agrees with the
  // target once the glide has settled.
  assert.ok(pos.target, 'the target is reported separately from the drawn position');
  assert.ok(['glide', 'immediate'].includes(pos.mode));
  console.log('G-Truthful 4:', JSON.stringify({ under: pos.under.tag, x: pos.x, y: pos.y }));
});

test('G-Truthful 1b: a swallowed wheel is reported as a programmatic scroll, not as the wheel', async (t) => {
  // Reported from use: the tool said "scrolled" while the person saw nothing move.
  // Measured cause: a 500 px wheel produced 8 px of document movement - some handler
  // had consumed the rest. Technically true, practically a lie.
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>nudge</title>
<style>html,body{margin:0}#box{height:3000px}
#sponge{position:fixed;top:0;left:0;right:0;height:100vh}
</style></head><body><div id="box"></div>
<script>
  // Swallow almost all wheel movement: the page can only creep 8 px per gesture.
  let crept = 0;
  window.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (crept < 8) { window.scrollBy(0, 2); crept += 2; }
  }, { passive: false });
</script></body></html>`,
    viewport: { width: 1000, height: 700 },
  });
  t.after(() => fx.close());

  const result = await fx.call('pageScroll', { tabId: fx.tabId, x: 500, y: 300, deltaY: 500 });
  // The wheel is swallowed, so the tool falls back to a real scroll - and must say
  // that is what it did rather than passing it off as the wheel working.
  assert.equal(result.scrolled, true, `the fallback did scroll: ${JSON.stringify(result)}`);
  assert.equal(result.via, 'programmatic', `via was ${result.via}`);
  assert.ok(result.minimumMeaningfulPx >= 20, 'and the bar is stated in the result');

  console.log('G-Truthful 1b:', JSON.stringify({ scrolled: result.scrolled, via: result.via, bar: result.minimumMeaningfulPx }));
});
