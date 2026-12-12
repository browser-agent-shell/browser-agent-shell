// G-Stale - a ref from an old snapshot must fail closed.
//
// The dangerous failure is not "the ref errors", it is "the ref resolves to a
// different element and the agent clicks there". So the gate asserts both:
// the call is refused, AND the page saw no click at all.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, pageState } from './_fixture.mjs';

const PAGE = (n = 1) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>stale ${n}</title><style>html,body{margin:0;font:14px system-ui}</style></head>
<body>
<h1>page ${n}</h1>
<button id="a" style="position:absolute;left:100px;top:200px;width:120px;height:40px">Alpha</button>
<button id="b" style="position:absolute;left:100px;top:300px;width:120px;height:40px">Beta</button>
<div id="counter">clicks: 0</div>
<script>
  window.__clicks = 0;
  document.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    window.__clicks += 1;
    document.getElementById('counter').textContent = 'clicks: ' + window.__clicks;
  }));
</script></body></html>`;

test('G-Stale: a ref is refused after navigation and nothing is clicked', async (t) => {
  const fx = await fixture({ html: PAGE(1) });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const alpha = snap.outline.find((i) => i.name === 'Alpha');
  assert.ok(alpha, 'snapshot has the Alpha button');

  // The ref works before navigation.
  await fx.call('pageClick', { tabId: fx.tabId, ref: alpha.ref });
  assert.equal((await pageState(fx.page)).clicks, 1, 'the fresh ref clicked');

  // Navigate: same origin, same document shape, different document.
  await fx.page.goto(`${fx.url}?v=2`, { waitUntil: 'domcontentloaded' });
  await fx.page.waitForTimeout(150);

  let refusal = null;
  try {
    await fx.call('pageClick', { tabId: fx.tabId, ref: alpha.ref });
  } catch (err) {
    refusal = err;
  }
  assert.ok(refusal, 'clicking a stale ref must throw');
  assert.match(String(refusal.message), /STALE_REF|stale/i, `unexpected error: ${refusal.message}`);

  const after = await pageState(fx.page);
  assert.equal(after.clicks, 0, 'the new document received no click - the old ref did not resolve onto anything');

  // And the lease was not left held by a half-run action.
  const lease = await fx.call('lease.state');
  assert.ok(['IDLE', 'YIELDED'].includes(lease.state), `lease should not stay held, was ${lease.state}`);
});

test('G-Stale: refs are never reused, and a navigated-away element is reported detached', async (t) => {
  const fx = await fixture({ html: PAGE(2) });
  t.after(() => fx.close());

  const first = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const firstAlpha = first.outline.find((i) => i.name === 'Alpha');
  const second = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const secondAlpha = second.outline.find((i) => i.name === 'Alpha');

  assert.ok(firstAlpha && secondAlpha);
  assert.notEqual(
    firstAlpha.ref,
    secondAlpha.ref,
    'a new snapshot must hand out new refs, so an old handle cannot silently mean something else',
  );

  // Remove the element the ref points at, then use the ref.
  await fx.page.evaluate(() => document.getElementById('a').remove());
  let refused = null;
  try {
    await fx.call('pageClick', { tabId: fx.tabId, ref: secondAlpha.ref });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'a ref to a removed element must fail');
  assert.match(String(refused.message), /detached|stale/i);
  assert.equal((await pageState(fx.page)).clicks, 0, 'nothing was clicked');
});

test('G-Stale: a ref that was never issued is refused, not guessed', async (t) => {
  const fx = await fixture({ html: PAGE(3) });
  t.after(() => fx.close());
  await fx.call('pageSnapshot', { tabId: fx.tabId });

  for (const bogus of ['e9999', 'not-a-ref', '']) {
    let refused = null;
    try {
      await fx.call('pageClick', { tabId: fx.tabId, ref: bogus });
    } catch (err) {
      refused = err;
    }
    assert.ok(refused, `ref "${bogus}" must be refused`);
  }
  assert.equal((await pageState(fx.page)).clicks, 0, 'none of the bogus refs clicked anything');
});
