// G-Wait - waiting for a condition instead of sleeping a fixed time.
//
// Every step in the real session that followed an action needed a hard-coded sleep: five
// seconds after a click, fifteen for Grok to answer. That is both too slow when the page
// is fast and still wrong when it is slow - there was no way to know "it is done" except
// by guessing.
//
// Claims:
//   1. selector: returns as soon as the element appears, and near-instantly if it exists;
//   2. a timeout is a reported outcome (ok:false, timedOut) with the state at that moment,
//      not a silent failure and not a hang;
//   3. text: finds text that arrives later;
//   4. navigation: reports the new url and documentId, so a ref from before is known stale;
//   5. idle: waits for network quiet, not just for a timer;
//   6. timeoutMs is capped by the schema, before the page is touched.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>wait page</title>
<style>body{margin:16px;font:14px system-ui}
#late{position:absolute;left:20px;top:200px}#text{position:absolute;left:20px;top:240px}
a{position:absolute;left:20px}
#go{top:300px}#hash{top:330px}</style></head><body>
<h1>wait page</h1>
<div id="early">already here</div>
<div id="late">not yet</div>
<div id="text">nothing</div>
<a id="go" href="/next">go to next page</a>
<a id="hash" href="#bottom">jump down</a>
<div id="bottom" style="position:absolute;top:600px">bottom</div>
<script>
  setTimeout(() => {
    const el = document.createElement('span');
    el.id = 'appeared';
    el.textContent = 'appeared after 700ms';
    document.getElementById('late').appendChild(el);
  }, 700);
  setTimeout(() => { document.getElementById('text').textContent = 'answer ready'; }, 400);
</script></body></html>`;

const NEXT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>next page</title></head>
<body><h1>next page</h1><p>arrived</p></body></html>`;

test('G-Wait: conditions are waited for, and a timeout says what it saw', async (t) => {
  // startServer takes html(string) or html(req) -> string, not a Node handler.
  const server = await startServer((req) => (req.url === '/next' ? NEXT : PAGE));
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); await server.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // 1. An element that appears at 700ms.
  const first = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'selector',
    selector: '#appeared',
    timeoutMs: 8000,
  });
  assert.equal(first.ok, true);
  assert.ok(first.waitedMs >= 400 && first.waitedMs < 4000, `waited for the element, ${first.waitedMs}ms`);
  assert.equal(first.matched?.selector, '#appeared');

  // An element already there returns almost immediately.
  const quick = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'selector',
    selector: '#early',
    timeoutMs: 8000,
  });
  assert.equal(quick.ok, true);
  assert.ok(quick.waitedMs < 400, `did not re-wait for something present, ${quick.waitedMs}ms`);

  // 2. A condition that never comes: reported, with what was there at the time.
  const missing = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'selector',
    selector: '#never-appears',
    timeoutMs: 600,
  });
  assert.equal(missing.ok, false, 'a timeout is an outcome, not an exception');
  assert.equal(missing.timedOut, true);
  assert.equal(missing.matched?.count, 0, 'and it says how many matched at the end');
  assert.ok(missing.waitedMs >= 500);

  // 3. Text that arrives later.
  const text = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'text',
    text: 'answer ready',
    timeoutMs: 8000,
  });
  assert.equal(text.ok, true);
  assert.ok(text.waitedMs < 5000);

  // 4. Navigation: a new document, identified against the one before the click.
  const before = await swCall(env.sw, 'pageSnapshot', { tabId });
  const go = before.outline.find((i) => i.name === 'go to next page');
  await swCall(env.sw, 'pageClick', { tabId, ref: go.ref });
  const nav = await swCall(env.sw, 'pageWaitFor', {
    tabId,
    kind: 'navigation',
    sinceDocumentId: before.documentId,
    timeoutMs: 10000,
  });
  assert.equal(nav.ok, true);
  assert.match(nav.url, /\/next$/, 'reports the destination');
  assert.equal(nav.title, 'next page');
  assert.ok(nav.documentId, 'and the new documentId');
  assert.notEqual(nav.documentId, before.documentId, 'which differs from the old document');

  // 4b. An in-page anchor is not a navigation, and saying ok for it would be a lie.
  const anchorPage = await env.newPage(server.url);
  const anchorTab = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    const matching = tabs.filter((tb) => (tb.url ?? '').startsWith(origin));
    return matching.at(-1)?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'tabsSelect', anchorTab);
  const anchorSnap = await swCall(env.sw, 'pageSnapshot', { tabId: anchorTab });
  const hash = anchorSnap.outline.find((i) => i.name === 'jump down');
  assert.ok(hash?.ref, 'the in-page link has a ref');
  await swCall(env.sw, 'pageClick', { tabId: anchorTab, ref: hash.ref });
  const noNav = await swCall(env.sw, 'pageWaitFor', {
    tabId: anchorTab,
    kind: 'navigation',
    sinceDocumentId: anchorSnap.documentId,
    timeoutMs: 900,
  });
  assert.equal(noNav.ok, false, 'an in-page anchor is not a navigation');
  assert.equal(noNav.timedOut, true);
  assert.equal(noNav.changed, false);
  assert.match(noNav.note, /in-page|same-document/i, 'and says why it is not one');
  await anchorPage.close().catch(() => {});

  // 5. idle waits for network quiet, not a bare timer.
  const idleTab = await env.sw.evaluate(async (origin) => {
    const tabId = await new Promise((resolve) => {
      chrome.tabs.create({ url: origin + '/', active: false }, (tab) => resolve(tab.id));
    });
    return tabId;
  }, server.origin);
  await swCall(env.sw, 'tabsSelect', idleTab);
  const idle = await swCall(env.sw, 'pageWaitFor', { tabId: idleTab, kind: 'idle', quietMs: 400, timeoutMs: 8000 });
  assert.equal(idle.ok, true);
  assert.ok(idle.waitedMs >= 300, `waited for quiet, ${idle.waitedMs}ms`);

  // 6. The schema caps the timeout before anything reaches the page.
  await assert.rejects(
    () => swCall(env.sw, 'pageWaitFor', { tabId, kind: 'selector', selector: '#early', timeoutMs: 99999 }),
    /timeoutMs|30000|maximum/i,
  );

  console.log('G-Wait:', JSON.stringify({
    selector: first.waitedMs, quick: quick.waitedMs, timedOut: missing.waitedMs, idle: idle.waitedMs,
  }));
});

test('G-Wait-Idle: an open event stream does not make "idle" unreachable, and the wait is bounded by timeoutMs', async (t) => {
  // A second server holds an EventSource open for the whole test, like a realtime app.
  const streams = [];
  const sse = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('data: hello\n\n');
    streams.push(res);
  });
  await new Promise((resolve) => sse.listen(0, '127.0.0.1', resolve));
  const ssePort = sse.address().port;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>live</title></head><body>
<h1>live feed</h1><script>window.openStream = () => new EventSource('http://127.0.0.1:${ssePort}/stream');</script></body></html>`;
  const server = await startServer(html);
  const env = await launchWithExtension();
  t.after(async () => {
    for (const res of streams) res.destroy();
    await env.close();
    await server.close();
    await new Promise((resolve) => sse.close(resolve));
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);
  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);
  await swCall(env.sw, 'pageSnapshot', { tabId });

  // The stream opens while the wait is watching the network, so it is seen.
  const started = Date.now();
  const waiting = swCall(env.sw, 'pageWaitFor', { tabId, kind: 'idle', quietMs: 500, timeoutMs: 5000 });
  await page.waitForTimeout(300);
  await page.evaluate(() => window.openStream());
  const idle = await waiting;
  const took = Date.now() - started;
  assert.ok(took < 6500, `the whole wait is bounded by timeoutMs, took ${took} ms`);
  assert.equal(idle.ok, true, `idle despite the open stream: ${JSON.stringify(idle.matched)}`);
  assert.ok(idle.matched?.network?.ignoredLongLived >= 1, `the stream is reported: ${JSON.stringify(idle.matched)}`);
});
