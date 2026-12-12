// G-Find - locating an element must not require reading the whole page.
//
// The claim under test is narrower than "search works". It is: a ref from `find`
// is usable by `page_click` **immediately**, with no snapshot in between, and the
// match tier is reported so the agent knows whether it got an exact hit or a
// substring guess.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

function bigPage() {
  const wall = Array.from({ length: 300 }, (_, i) => `<a href="#n${i}">nav item ${i}</a>`).join(' ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>find</title>
<style>html,body{margin:0;font:14px system-ui}#target{position:absolute;left:200px;top:400px;width:160px;height:44px}
#prefix{position:absolute;left:200px;top:460px;width:160px;height:44px}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style></head><body>
<h1>find page</h1>
<div id="wall" style="font-size:11px">${wall}</div>
<button id="target">Press me</button>
<button id="prefix">Press me later</button>
<button id="hidden" class="visually-hidden">Press me hidden</button>
<script>
  window.__clicks = 0; window.__which = [];
  for (const id of ['target','prefix','hidden']) {
    document.getElementById(id).addEventListener('click', () => {
      window.__clicks++; window.__which.push(id);
    });
  }
</script></body></html>`;
}

async function setup(t) {
  const fx = await fixture({ html: bigPage(), viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

test('G-Find: exact match wins, and its ref clicks immediately with no snapshot', async (t) => {
  const fx = await setup(t);

  // Deliberately no pageSnapshot call before this.
  const found = await fx.call('pageFind', { tabId: fx.tabId, query: 'Press me' });
  assert.equal(found.matchedBy, 'exact', `expected exact, got ${found.matchedBy}`);
  assert.equal(found.total, 1, `expected exactly one exact match, got ${found.total}: ${JSON.stringify(found.results)}`);
  const hit = found.results[0];
  assert.equal(hit.name, 'Press me');
  assert.equal(hit.role, 'button');
  assert.ok(hit.ref, 'a ref is returned');

  // The ref must work straight away - this is the whole point.
  await fx.call('pageClick', { tabId: fx.tabId, ref: hit.ref });
  assert.equal(await fx.page.evaluate(() => window.__clicks), 1, 'the find-ref clicked the button');
  assert.deepEqual(await fx.page.evaluate(() => window.__which), ['target'], 'and it clicked the right one');
});

test('G-Find: prefix and contains tiers are reported, and exact still wins', async (t) => {
  const fx = await setup(t);

  // 'press' is a prefix of "Press me", not an exact match - and the tier says so.
  const prefix = await fx.call('pageFind', { tabId: fx.tabId, query: 'press' });
  assert.equal(prefix.matchedBy, 'prefix', `case-insensitive prefix expected, got ${prefix.matchedBy}`);
  assert.equal(prefix.results[0].name, 'Press me', 'the reported name keeps its real case');
  assert.ok(prefix.total >= 1);

  // Exact still beats prefix: searching the full label returns only that one.
  const exact = await fx.call('pageFind', { tabId: fx.tabId, query: 'press me' });
  assert.equal(exact.matchedBy, 'exact', 'a full-label query is an exact match');

  const contains = await fx.call('pageFind', { tabId: fx.tabId, query: 'ress m' });
  assert.equal(contains.matchedBy, 'contains', `expected contains, got ${contains.matchedBy}`);
  assert.ok(contains.total >= 1);
  assert.ok(
    contains.results.every((r) => r.matchedBy === 'contains'),
    'each result carries the tier that matched it',
  );

  const later = await fx.call('pageFind', { tabId: fx.tabId, query: 'Press me later' });
  assert.equal(later.matchedBy, 'exact');
  assert.equal(later.results[0].name, 'Press me later');
});

test('G-Find: hidden elements are excluded by default and available on request', async (t) => {
  const fx = await setup(t);

  const visibleOnly = await fx.call('pageFind', { tabId: fx.tabId, query: 'Press me hidden' });
  assert.equal(visibleOnly.total, 0, 'a visually hidden element is not returned by default');

  const withHidden = await fx.call('pageFind', {
    tabId: fx.tabId,
    query: 'Press me hidden',
    includeHidden: true,
  });
  assert.equal(withHidden.total, 1, 'includeHidden returns it');
  assert.equal(withHidden.results[0].name, 'Press me hidden');
});

test('G-Find: role search works on its own, and no match is an empty list not an error', async (t) => {
  const fx = await setup(t);

  const buttons = await fx.call('pageFind', { tabId: fx.tabId, role: 'button' });
  assert.equal(buttons.matchedBy, 'role');
  assert.ok(buttons.total >= 2, `expected at least the two visible buttons, got ${buttons.total}`);
  assert.ok(buttons.results.every((r) => r.role === 'button'));

  const none = await fx.call('pageFind', { tabId: fx.tabId, query: 'nothing matches this string' });
  assert.equal(none.total, 0);
  assert.deepEqual(none.results, []);
  assert.equal(none.matchedBy, null);

  // A find with neither query nor role is a caller mistake and says so.
  let refused = null;
  try {
    await fx.call('pageFind', { tabId: fx.tabId });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused);
  assert.match(String(refused.message), /BAD_ARGS/);
});

test('G-Find: it is much smaller than a snapshot on the same page', async (t) => {
  const fx = await setup(t);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const found = await fx.call('pageFind', { tabId: fx.tabId, query: 'Press me' });

  const snapBytes = JSON.stringify(snap.outline).length;
  const findBytes = JSON.stringify(found).length;
  assert.ok(
    snapBytes > findBytes * 10,
    `find should be far smaller than the outline (snapshot ${snapBytes}B, find ${findBytes}B)`,
  );
  console.log('G-Find size:', JSON.stringify({ outlineEntries: snap.outline.length, snapBytes, findBytes }));
});
