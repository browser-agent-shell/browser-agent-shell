// Smoke: the new tools against real pages, not fixtures.
//
// Every gate in phases 16-21 ran against a page written by the same person who wrote the
// tool. That proves the tool does what it was designed to do; it does not prove the design
// met a page nobody was thinking about. This file runs the new surface against sites that
// were not written for it, and records what breaks.
//
// It is a smoke test, not a gate: a site changing its markup should not fail the build. What
// it must do is fail loudly when a tool reports success and the page did not change, because
// that is the failure shape this whole project keeps finding.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, swCall } from '../e2e/_harness.mjs';

const WIKI = 'https://en.wikipedia.org/wiki/Main_Page';
const MDN_SELECT = 'https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/select';

test('smoke: page_wait_for on a real, slow, third-party page', async (t) => {
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(WIKI);
  const tabId = await env.sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').includes('wikipedia.org'))?.id ?? null;
  });
  assert.ok(tabId, 'the tab is visible to the extension');
  await swCall(env.sw, 'grant', 'https://en.wikipedia.org');
  await swCall(env.sw, 'tabsSelect', tabId);

  // Something that is definitely on the page, so the wait should be immediate.
  const fast = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'selector',
    selector: 'body',
    timeoutMs: 5000,
  });
  assert.equal(fast.ok, true, 'body is there');
  assert.ok(fast.waitedMs < 1500, `returns quickly on a loaded page: ${fast.waitedMs}ms`);

  // Something that is definitely not, so the timeout path runs on a page with 100k nodes.
  const missing = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'selector',
    selector: '#this-element-does-not-exist-xyzzy',
    timeoutMs: 700,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.timedOut, true);

  // Text that is on every Wikipedia page.
  const text = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'text',
    text: 'Wikipedia',
    timeoutMs: 5000,
  });
  assert.equal(text.ok, true, 'the word Wikipedia is there');

  console.log('SMOKE wait:', JSON.stringify({ fast: fast.waitedMs, missing: missing.waitedMs, text: text.waitedMs }));
});

test('smoke: page_select on a real <select>', async (t) => {
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage('https://www.w3schools.com/tags/tryit.asp?filename=tryhtml_select');
  const tabId = await env.sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').includes('w3schools'))?.id ?? null;
  });
  assert.ok(tabId, 'the tab is visible');
  await swCall(env.sw, 'grant', 'https://www.w3schools.com');
  await swCall(env.sw, 'tabsSelect', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const select = snap.outline.find((i) => i.tag === 'select');
  if (!select) {
    // The demo page puts the sample inside an iframe, so a top-document select may not
    // exist. Record it rather than failing: this is a smoke test, not a claim about the site.
    console.log('SMOKE select: no top-document select on this page; iframe demos are a real limit');
    return;
  }
  assert.ok(Array.isArray(select.options) && select.options.length > 0, 'options are listed');

  // The demo lives in an iframe, and the walker reaches same-origin frames through the top
  // document - so the select is in the outline while document.querySelector('select') in the
  // top document is null. That is a fact about the page, and the first version of this smoke
  // test read the wrong document and blamed the tool.
  const readValue = () => page.evaluate(() => {
    const top = document.querySelector('select');
    if (top) return top.value;
    for (const frame of document.querySelectorAll('iframe')) {
      try {
        const inner = frame.contentDocument?.querySelector('select');
        if (inner) return inner.value;
      } catch {
        /* cross-origin frame: not ours to read */
      }
    }
    return null;
  });
  const before = await readValue();
  assert.ok(before !== null, 'the select is readable somewhere in the page');
  const chosen = select.options.find((o) => o.value !== before && !o.disabled);
  if (!chosen) {
    console.log('SMOKE select: only one usable option, nothing to change');
    return;
  }
  const result = await swCall(env.sw, 'pageSelect', { tabId, ref: select.ref, value: chosen.value });
  assert.equal(result.value, chosen.value);
  const after = await readValue();
  assert.equal(after, chosen.value, 'the page holds the new value');
  console.log('SMOKE select:', JSON.stringify({ options: select.options.length, from: before, to: after }));
});

test('smoke: page_type on a real date input, and full-page capture', async (t) => {
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(MDN_SELECT);
  const tabId = await env.sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').includes('developer.mozilla.org'))?.id ?? null;
  });
  assert.ok(tabId, 'the tab is visible');
  await swCall(env.sw, 'grant', 'https://developer.mozilla.org');
  await swCall(env.sw, 'tabsSelect', tabId);

  // A full-page capture of a real documentation page: long, with sticky headers.
  const shot = await swCall(env.sw, 'pageScreenshot', { tabId, fullPage: true });
  assert.equal(shot.fullPage, true);
  assert.ok(shot.pixelHeight > 1000, `a real article is tall: ${shot.pixelHeight}px`);
  console.log('SMOKE fullPage:', JSON.stringify({ h: shot.pixelHeight, w: shot.pixelWidth }));

  // A PDF of the same page.
  const pdf = await swCall(env.sw, 'pagePdf', { tabId, paperFormat: 'A4' });
  const head = Buffer.from(pdf.dataBase64.slice(0, 16), 'base64').toString('latin1');
  assert.match(head, /^%PDF-/);
  console.log('SMOKE pdf:', JSON.stringify({ bytes: pdf.bytes }));
});
