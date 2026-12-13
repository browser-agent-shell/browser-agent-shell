// Spike: what does Chrome report when a download is cut off mid-transfer?
//
// The download gate hung on this case, which means one of three things and guessing
// between them is exactly what this project does not do:
//   - Chrome emits `canceled` and the tool's message path was wrong;
//   - Chrome emits nothing after `inProgress`, so only the timeout ends it;
//   - Chrome never starts it at all (a blocked/dangerous download prompt).
//
// This logs every event with its timestamp and then reports which of the three it was.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const BODY = Buffer.from('%PDF-1.4\n' + 'x'.repeat(4000));

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>cut</title>
<style>body{margin:16px;font:14px system-ui}a{position:absolute;left:20px;top:60px}</style></head><body>
<h1>cut</h1><a id="cut" href="/truncated" download="half.pdf">Download a truncated file</a></body></html>`;

test('spike: truncated download events', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); await server.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const proxy = http.createServer((req, res) => {
    if (req.url === '/truncated') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="half.pdf"',
        'content-length': String(BODY.length),
      });
      res.write(BODY.subarray(0, 100));
      setTimeout(() => res.destroy(), 50);
      return;
    }
    res.writeHead(404).end('nope');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;
  t.after(() => new Promise((r) => proxy.close(r)));

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'grant', proxyOrigin);
  await swCall(env.sw, 'tabsSelect', tabId);
  await page.evaluate((o) => { document.getElementById('cut').href = o + '/truncated'; }, proxyOrigin);

  // Record events directly, in the worker, with timestamps.
  const armed = await env.sw.evaluate(async (id) => {
    globalThis.__dl = [];
    globalThis.__t0 = Date.now();
    if (!globalThis.__dlL) {
      globalThis.__dlL = (source, method, params) => {
        if (method.startsWith('Page.download')) {
          globalThis.__dl.push({ t: Date.now() - globalThis.__t0, method, params });
        }
      };
      chrome.debugger.onEvent.addListener(globalThis.__dlL);
    }
    return id;
  }, tabId);
  assert.equal(armed, tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const cut = snap.outline.find((i) => /truncated file/.test(i.name ?? ''));
  await swCall(env.sw, 'pageClick', { tabId, ref: cut.ref });

  await new Promise((r) => setTimeout(r, 6000));
  const events = await env.sw.evaluate(async () => globalThis.__dl ?? []);
  console.log('SPIKE truncated events:', JSON.stringify(events, null, 1).slice(0, 2000));
  console.log('SPIKE event count:', events.length);
  const terminal = events.filter((e) => e.params?.state === 'completed' || e.params?.state === 'canceled');
  console.log('SPIKE terminal states:', JSON.stringify(terminal.map((e) => e.params.state)));
});
