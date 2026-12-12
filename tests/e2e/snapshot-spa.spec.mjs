// Observation gates: a static page, a late-rendering SPA, and a closed shadow root.
//
// The B3 diagnosis (docs/b3-diagnosis.md) found that the empty snapshots came from
// the walker's own depth limit and from trusting checkVisibility() over layout.
// The tests below are the regression pins for both, plus the explicit diagnostic
// for a shadow root the walker genuinely cannot enter.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

/** A page with a deep interactive subtree and a flat wall of links. */
function deepPage({ depth, links = 40 }) {
  const open = Array.from({ length: depth }, (_, i) => `<div class="d${i}">`).join('');
  const close = '</div>'.repeat(depth);
  const wall = Array.from({ length: links }, (_, i) => `<a href="#l${i}">link ${i}</a>`).join(' ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>deep</title></head>
<body><h1 id="h">deep page</h1>
${open}<button id="deepbtn">Deep button</button>${close}
<div id="wall">${wall}</div>
</body></html>`;
}

test('G-Snapshot: a static page yields 200+ elements including text', async (t) => {
  const fx = await fixture({ html: deepPage({ depth: 8, links: 220 }) });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.outline.length >= 200, `expected ≥200 outline entries, got ${snap.outline.length}`);
  assert.ok(
    snap.outline.some((i) => i.role === 'heading' && /deep page/.test(i.name)),
    'the heading is in the outline with its text',
  );
  const links = snap.outline.filter((i) => i.role === 'link');
  assert.ok(links.length >= 200, `expected ≥200 links, got ${links.length}`);
  assert.ok(links.every((l) => l.ref), 'every interactive node got a ref');

  // Refusals must be visible in diagnostics, not silent.
  assert.equal(snap.diagnostics.totalNodes > 200, true);
  assert.equal(typeof snap.diagnostics.skipped.zeroBox, 'number');
  console.log('static:', JSON.stringify({ outline: snap.outline.length, diag: snap.diagnostics }));
});

test('B3 regression: interactive nodes below 15 levels deep are still found', async (t) => {
  // The bug was a walker that stopped at depth 15 while the page nested its
  // controls ~31 levels down. 24 levels is enough to prove the limit moved.
  const fx = await fixture({ html: deepPage({ depth: 24, links: 5 }) });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = snap.outline.find((i) => i.name === 'Deep button');
  assert.ok(button, 'a button 24 levels deep must appear in the outline');
  assert.ok(button.ref, 'and get a ref, so it can be clicked');

  // And it must actually be clickable, which is the point of having the ref.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  const clicked = await fx.page.evaluate(() => {
    const b = document.getElementById('deepbtn');
    return { focused: document.activeElement === b };
  });
  assert.equal(clicked.focused, true, 'the deep button received the click');

  // The same page with the old limit must be measurably worse: this is what makes
  // the depth fix a finding rather than a preference. The claim is about
  // actionability, so it is asserted on the ref: at depth 15 the button's *text*
  // still leaks out through its ancestor containers, but the button itself is
  // never reached, so there is nothing to click.
  const shallow = await fx.call('pageSnapshot', { tabId: fx.tabId, maxDepth: 15 });
  const shallowRef = shallow.outline.find((i) => i.name === 'Deep button' && i.ref);
  assert.equal(shallowRef, undefined, 'at depth 15 the button gets no ref - the old limit really did cut it');
  // At depth 15 the button is not merely unclickable - it is absent, and after the
  // `emitsText` fix nothing of it leaks through its ancestors either. That is a
  // stronger claim than the old "text-only rows remain": the old limit made the
  // whole subtree invisible, which is exactly what made snapshots look empty.
  const shallowLeakedText = shallow.outline.filter((i) => i.name === 'Deep button').length;
  assert.equal(shallowLeakedText, 0, 'at depth 15 nothing of the button should reach the outline');
  console.log('depth:', JSON.stringify({
    deepOutline: snap.outline.length,
    shallowOutline: shallow.outline.length,
    deepFoundButton: Boolean(button?.ref),
    shallowFoundButton: Boolean(shallowRef),
    shallowLeakedText,
  }));
});

test('G-Snapshot: a page that renders late is picked up on retry', async (t) => {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>spa</title></head>
<body><div id="root"></div>
<script>
  // Renders 800 ms after load, like a hydrated client app.
  setTimeout(() => {
    const root = document.getElementById('root');
    root.innerHTML = '<h1 id="h">Rendered late</h1>' +
      Array.from({ length: 30 }, (_, i) => '<button id="b' + i + '">Action ' + i + '</button>').join('') +
      '<input id="q" name="q" />';
  }, 800);
</script></body></html>`;

  const fx = await fixture({ html });
  t.after(() => fx.close());

  const immediate = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const immediateButtons = immediate.outline.filter((i) => i.role === 'button').length;

  // Retry until the content appears, bounded - this is the product behaviour for
  // a page that is not done rendering, not an unbounded wait.
  let snap = immediate;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (snap.outline.filter((i) => i.role === 'button').length >= 30) break;
    await fx.page.waitForTimeout(250);
    snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  }

  const buttons = snap.outline.filter((i) => i.role === 'button');
  assert.ok(buttons.length >= 30, `expected 30 buttons after retry, got ${buttons.length} (immediate snapshot saw ${immediateButtons})`);
  assert.ok(snap.outline.some((i) => i.role === 'heading' && /Rendered late/.test(i.name)));
  const input = snap.outline.find((i) => i.tag === 'input');
  assert.ok(input, 'the late-rendered input is visible');
  assert.equal(input.sensitive, false, 'a plain search field is not sensitive');

  console.log('spa:', JSON.stringify({ immediateButtons, afterRetryButtons: buttons.length }));
});

test('G-Snapshot: a closed shadow root is counted, not silently dropped', async (t) => {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>shadow</title></head>
<body>
<h1>shadow page</h1>
<x-closed></x-closed>
<x-closed><span slot="x">fallback</span></x-closed>
<button id="light">Light button</button>
<script>
  class Closed extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'closed' });
      root.innerHTML = '<button id="inner">Inside closed root</button><a href="#x">inner link</a>';
    }
  }
  customElements.define('x-closed', Closed);
</script>
</body></html>`;

  const fx = await fixture({ html });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.outline.some((i) => i.name === 'Light button'), 'light DOM is visible');

  const skippedClosed = snap.diagnostics.skipped.shadowClosed;
  const readClosed = snap.diagnostics.shadowRoots.closed;
  const foundInside = snap.outline.some((i) => i.name === 'Inside closed root');

  // Either the extension can read it (chrome.dom.openOrClosedShadowRoot) or it
  // must say so in diagnostics. Silence is the failure mode being tested.
  assert.ok(
    readClosed > 0 || skippedClosed > 0,
    `a closed shadow root must be either read or counted, got read=${readClosed} skipped=${skippedClosed}`,
  );
  if (foundInside) {
    assert.ok(readClosed > 0, 'if content inside was found, the closed root must be counted as read');
  }
  assert.ok(snap.outline.some((i) => i.name === 'Light button'), 'light DOM unaffected');

  console.log('shadow:', JSON.stringify({
    readClosed,
    skippedClosed,
    foundInside,
    shadowRoots: snap.diagnostics.shadowRoots,
  }));
});

test('G-Snapshot: an aria-hidden subtree is counted but still walked', async (t) => {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>aria</title></head>
<body><h1>aria page</h1>
<div aria-hidden="true"><button id="hidden-btn">Hidden but clickable</button></div>
<button id="normal">Normal</button></body></html>`;
  const fx = await fixture({ html });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.diagnostics.skipped.ariaHidden > 0, 'the aria-hidden node is counted');
  // Still present in the outline: hiding it from the agent would be worse than
  // marking it, because the page can still act on a click there.
  assert.ok(
    snap.outline.some((i) => i.name === 'Hidden but clickable'),
    'aria-hidden content is marked, not erased from the page',
  );
});
