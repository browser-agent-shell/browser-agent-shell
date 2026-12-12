// G-Batch - several actions in one call, without losing the safety rails.
//
// Batching is only worth having if it stays interruptible and refuses to become a
// way to submit ten things at once. So the gate is mostly about the guards:
// action tools only, a lease check between steps, one confirmation for submit
// steps, and an honest report of where it stopped.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, pageState } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>batch</title>
<style>html,body{margin:0;font:14px system-ui}
#hits{position:absolute;left:120px;top:120px;width:160px;height:44px}
#q{position:absolute;left:120px;top:200px;width:220px;padding:4px}
#send{position:absolute;left:120px;top:260px;width:160px;height:40px}
#out{position:absolute;left:120px;top:320px}
</style></head><body>
<button id="hits">Hit</button>
<input id="q" name="q" placeholder="text">
<button id="send" type="submit">Send</button>
<div id="out">0</div>
<script>
  window.__hits = 0;
  document.getElementById('hits').addEventListener('click', () => {
    window.__hits++;
    document.getElementById('out').textContent = String(window.__hits);
  });
  document.getElementById('send').addEventListener('click', () => {
    window.__sent = true;
    document.getElementById('out').textContent = 'sent';
  });
  window.__sent = false;
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  t.after(() => fx.close());
  return { fx, snap };
}

test('G-Batch: ten clicks in one call reach the page ten times', async (t) => {
  const { fx, snap } = await setup(t);
  const hit = snap.outline.find((i) => i.name === 'Hit');
  assert.ok(hit);

  const result = await fx.call('pageBatch', {
    tabId: fx.tabId,
    actions: Array.from({ length: 10 }, () => ({ tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } })),
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.aborted, false);
  assert.equal(result.results.length, 10, 'all ten steps ran');
  assert.ok(result.results.every((r) => r.ok));
  assert.equal(await fx.page.evaluate(() => window.__hits), 10, 'the page saw ten clicks');
  console.log('G-Batch clicks:', JSON.stringify({ steps: result.results.length, ms: result.ms }));
});

test('G-Batch: a non-action tool is refused before anything runs', async (t) => {
  const { fx, snap } = await setup(t);
  const hit = snap.outline.find((i) => i.name === 'Hit');

  let refused = null;
  try {
    await fx.call('pageBatch', {
      tabId: fx.tabId,
      actions: [
        { tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } },
        { tool: 'page_snapshot', args: {} },
      ],
    });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'a snapshot inside a batch is refused');
  assert.match(String(refused.message), /BAD_ARGS/);
  assert.match(String(refused.message), /page_snapshot/);
  assert.equal(await fx.page.evaluate(() => window.__hits), 0, 'nothing ran');
});

test('G-Batch: a submit-shaped step asks once, and declining runs nothing', async (t) => {
  const { fx, snap } = await setup(t);
  // Explicit, because the product default is "never ask" now.
  await fx.call('policy.write', { submitConfirm: 'always' });
  const hit = snap.outline.find((i) => i.name === 'Hit');
  const send = snap.outline.find((i) => i.name === 'Send');

  // "Send" is submit-shaped by name, so the batch must stop and ask.
  const batchPromise = fx.call('pageBatch', {
    tabId: fx.tabId,
    actions: [
      { tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } },
      { tool: 'page_click', args: { tabId: fx.tabId, ref: send.ref } },
    ],
  });
  await fx.page.waitForTimeout(250);

  const pendings = await fx.call('pendingConfirmList');
  assert.equal(pendings.length, 1, `expected exactly one confirmation, got ${pendings.length}`);
  assert.match(pendings[0].summary, /submit-shaped/i);
  assert.match(pendings[0].summary, /index 1/, 'the confirmation names which step is submit-shaped');

  await fx.call('answerConfirm', pendings[0].id, false);
  let refused = null;
  try {
    await batchPromise;
  } catch (err) {
    refused = err;
  }
  assert.ok(refused);
  assert.match(String(refused.message), /NEEDS_CONFIRM/);
  assert.equal(await fx.page.evaluate(() => window.__hits), 0, 'declining ran no step at all');
  assert.equal(await fx.page.evaluate(() => window.__sent), false, 'nothing was sent');
});

test('G-Batch: the lease is checked before the first step, and an abort says where', async (t) => {
  const { fx, snap } = await setup(t);
  const hit = snap.outline.find((i) => i.name === 'Hit');

  // Put the lease in the user's hands, as a person touching the page would.
  await fx.call('lease.acquire', 'test');
  await fx.call('lease.yield', 'pointerdown');

  const result = await fx.call('pageBatch', {
    tabId: fx.tabId,
    actions: Array.from({ length: 5 }, () => ({ tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } })),
  });

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true, 'the batch must stop when the person has control');
  assert.equal(result.abortedAt, 0, 'and report the step it stopped at');
  assert.equal(result.results[0].code, 'LEASE_LOST');
  assert.equal(await fx.page.evaluate(() => window.__hits), 0, 'no click ran');
});

test('G-Batch: more than 50 actions is refused outright', async (t) => {
  const { fx, snap } = await setup(t);
  const hit = snap.outline.find((i) => i.name === 'Hit');

  let refused = null;
  try {
    await fx.call('pageBatch', {
      tabId: fx.tabId,
      actions: Array.from({ length: 51 }, () => ({ tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } })),
    });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused);
  assert.match(String(refused.message), /at most 50/);
});

test('G-Batch: a mixed batch types and clicks in order', async (t) => {
  const { fx, snap } = await setup(t);
  const input = snap.outline.find((i) => i.tag === 'input');
  const hit = snap.outline.find((i) => i.name === 'Hit');

  const result = await fx.call('pageBatch', {
    tabId: fx.tabId,
    actions: [
      { tool: 'page_type', args: { tabId: fx.tabId, ref: input.ref, text: 'batched' } },
      { tool: 'page_click', args: { tabId: fx.tabId, ref: hit.ref } },
      { tool: 'page_key', args: { tabId: fx.tabId, key: 'Tab' } },
    ],
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fx.page.evaluate(() => document.getElementById('q').value), 'batched');
  assert.equal(await fx.page.evaluate(() => window.__hits), 1);
  const state = await pageState(fx.page);
  void state;
});
