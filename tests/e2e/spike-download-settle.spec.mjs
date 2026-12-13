// Spike: does page_download settle on a truncated file, or hang?
//
// The gate hung here and the reason was not visible from outside. This calls the tool
// directly with a short timeout and prints how long the call took and what it said, so
// the next step is chosen from a measurement instead of a guess.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const BODY = Buffer.from('%PDF-1.4\n' + 'x'.repeat(4000));

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>cut2</title>
<style>body{margin:16px;font:14px system-ui}a{position:absolute;left:20px;top:60px}</style></head><body>
<h1>cut2</h1><a id="cut" href="/truncated" download="half.pdf">Truncated</a></body></html>`;

test('spike: page_download on a truncated file', async (t) => {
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

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const cut = snap.outline.find((i) => /Truncated/.test(i.name ?? ''));

  const startedAt = Date.now();
  let outcome;
  try {
    outcome = { resolved: await swCall(env.sw, 'pageDownload', { tabId, ref: cut.ref, timeoutMs: 3000 }) };
  } catch (err) {
    outcome = { rejected: String(err.message).slice(0, 300) };
  }
  const elapsed = Date.now() - startedAt;
  console.log('SPIKE settled in', elapsed, 'ms:', JSON.stringify(outcome));
  assert.ok(elapsed < 60000, `settled rather than hanging (${elapsed}ms)`);
});
