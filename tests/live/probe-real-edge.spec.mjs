// Probe: where the new tools meet pages nobody wrote them for.
//
// Three things fixtures cannot show:
//   1. idle on a page that talks to the network on its own - a wait that never ends is the
//      failure mode this kind exists to avoid;
//   2. navigation on a real link, where the new document arrives after the click;
//   3. what a refusal looks like when the caller is wrong - the message is the only thing an
//      agent has to correct itself with.
//
// Not a gate: this prints observations and only fails on a hang or a lie.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, swCall } from '../e2e/_harness.mjs';

const WIKI = 'https://en.wikipedia.org/wiki/Main_Page';

test('probe: idle, navigation, and refusal messages on a real site', async (t) => {
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(WIKI);
  const tabId = await env.sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').includes('wikipedia.org'))?.id ?? null;
  });
  await swCall(env.sw, 'grant', 'https://en.wikipedia.org');
  await swCall(env.sw, 'tabsSelect', tabId);

  // 1. idle on a page that is quiet after load.
  const startedAt = Date.now();
  const idle = await swCall(env.sw, 'pageWaitFor', { tabId, kind: 'idle', quietMs: 500, timeoutMs: 8000 });
  console.log('PROBE idle:', JSON.stringify({ ...idle, wall: Date.now() - startedAt }));

  // 2. navigation: click a real link, then wait for the new document.
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  // Only rows with a ref: an element that is laid out but invisible (visibility:hidden, the
  // collapsed left nav) has no ref, which is the fix this probe produced.
  // Any visible link inside the article body: the sidebar links are the hidden ones, which is
  // the point of this probe.
  const link = snap.outline.find(
    (i) => i.tag === 'a' && i.ref && i.href && /^\//.test(i.href) && (i.box?.y ?? 0) > 200 && (i.name ?? '').length > 3,
  );
  const hiddenRows = snap.outline.filter((i) => i.hidden).length;
  console.log('PROBE hidden rows (no ref, not clickable):', hiddenRows, 'of', snap.outline.length);
  console.log('PROBE link found:', link?.name ?? null);
  if (link?.ref) {
    const beforeDoc = await env.sw.evaluate(async (id) => {
      const frame = await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 });
      return frame?.documentId ?? null;
    }, tabId);
    await swCall(env.sw, 'pageClick', { tabId, ref: link.ref });
    const nav = await swCall(env.sw, 'pageWaitFor', { tabId, kind: 'navigation', timeoutMs: 15000 });
    console.log('PROBE navigation:', JSON.stringify({
      ok: nav.ok, waitedMs: nav.waitedMs, changed: nav.changed, url: nav.url,
      docDiffers: Boolean(beforeDoc && nav.documentId && beforeDoc !== nav.documentId),
    }));
  }

  // 3. Refusals: what an agent has to read and correct from.
  const refusals = {};
  for (const [name, run] of Object.entries({
    badSelectorState: () => swCall(env.sw, 'pageWaitFor', { tabId, kind: 'selector', selector: 'body', state: 'sideways' }),
    badKind: () => swCall(env.sw, 'pageWaitFor', { tabId, kind: 'eventually' }),
    badTimeout: () => swCall(env.sw, 'pageWaitFor', { tabId, kind: 'selector', selector: 'body', timeoutMs: 10 }),
    selectMissingRef: () => swCall(env.sw, 'pageSelect', { tabId, ref: 'e999999', value: 'x' }),
    selectOnNonSelect: () => swCall(env.sw, 'pageSelect', { tabId, ref: 'e999999', value: 'x' }),
    pasteNothing: () => swCall(env.sw, 'pageClipboard', { tabId, action: 'write' }),
    pdfBadPaper: () => swCall(env.sw, 'pagePdf', { tabId, paperFormat: 'A99' }),
    dropRelative: () => swCall(env.sw, 'pageDropFiles', { tabId, x: 10, y: 10, paths: ['rel.png'] }),
  })) {
    try {
      await run();
      refusals[name] = 'NO REFUSAL (that is the bug)';
    } catch (err) {
      // First 160 chars: what an agent actually sees and reasons from.
      refusals[name] = String(err.message).replace(/\s+/g, ' ').slice(0, 160);
    }
  }
  console.log('PROBE refusals:', JSON.stringify(refusals, null, 1));
});

test('probe: page_select against a large option list, and a wrong label', async (t) => {
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // A local page, because about:blank is a privileged origin the tool refuses to drive - which
  // is correct, and is what the first version of this probe measured instead of the select.
  const { startServer } = await import('../e2e/_harness.mjs');
  const server = await startServer(`<!doctype html><title>big</title>
    <select id="c">${Array.from({ length: 250 }, (_, i) => `<option value="v${i}">Country ${i}</option>`).join('')}</select>`);
  t.after(async () => { await server.close(); });

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const select = snap.outline.find((i) => i.tag === 'select');
  console.log('PROBE bigSelect:', JSON.stringify({
    options: select?.options?.length ?? null,
    truncated: select?.optionsTruncated ?? null,
  }));

  // 250 options, 50 listed: the agent can still pick one it cannot see, by label or value.
  const picked = await swCall(env.sw, 'pageSelect', { tabId, ref: select.ref, value: 'v240' });
  const pageValue = await page.evaluate(() => document.getElementById('c').value);
  console.log('PROBE bigSelect pick beyond the list:', JSON.stringify({ result: picked.value, page: pageValue }));

  try {
    await swCall(env.sw, 'pageSelect', { tabId, ref: select.ref, label: 'Country 999' });
    console.log('PROBE bigSelect wrong label: NO REFUSAL');
  } catch (err) {
    const message = String(err.message).replace(/\s+/g, ' ');
    console.log('PROBE bigSelect wrong label:', JSON.stringify({
      length: message.length,
      says: message.slice(0, 220),
      listsRealOptions: /Country \d+/.test(message),
    }));
  }

  // An unknown ref should say so, not "collected".
  try {
    await swCall(env.sw, 'pageClick', { tabId, ref: 'e999999' });
  } catch (err) {
    console.log('PROBE unknown ref:', JSON.stringify(String(err.message).replace(/\s+/g, ' ').slice(0, 180)));
  }
});
