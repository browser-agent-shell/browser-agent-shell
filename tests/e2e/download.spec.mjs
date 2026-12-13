// G-Download - the tool reports what Chrome said about the transfer.
//
// Measured in the phase-18 spike: Browser.setDownloadBehavior is not available on a
// session attached to a tab, and Page.setDownloadBehavior is refused as a browser-level
// command. So the agent cannot choose where a file goes. What does arrive is
// Page.downloadWillBegin (suggestedFilename) and Page.downloadProgress (receivedBytes,
// totalBytes, state) - Chrome's own account of the transfer.
//
// That is what this gate holds the tool to, because those claims are checkable:
//   1. a finished download reports the suggested filename and the real byte count;
//   2. bytes that disagree with the announced total are a failure, not a success;
//   3. a canceled transfer is a failure with its own reason;
//   4. a control that downloads nothing is refused after the timeout, not hung;
//   5. the result never claims a path, because this code cannot verify one.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const BODY = Buffer.from('%PDF-1.4\n' + 'x'.repeat(4000));

/** Run one call with a hard ceiling, so a harness hiccup fails instead of hanging. */
async function withCeiling(label, ms, fn) {
  let timer;
  const ceiling = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms (ceiling)`)), ms);
  });
  try {
    return await Promise.race([fn(), ceiling]);
  } finally {
    clearTimeout(timer);
  }
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>download page</title>
<style>body{margin:16px;font:14px system-ui}
button,a{position:absolute;left:20px;width:220px;display:block}
#ok{top:60px}#cut{top:110px}#noop{top:160px}</style></head><body>
<h1>download page</h1>
<a id="ok" href="/file" download="report.pdf">Download the report</a>
<a id="cut" href="/truncated" download="half.pdf">Download a truncated file</a>
<button id="noop">Just a button</button>
</body></html>`;

test('G-Download: reports the transfer Chrome completed, or why it did not', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); await server.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // /truncated announces more bytes than it sends, so the client sees a short transfer.
  const proxy = http.createServer((req, res) => {
    if (req.url === '/file') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="report.pdf"',
        'content-length': String(BODY.length),
      });
      res.end(BODY);
      return;
    }
    if (req.url === '/truncated') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="half.pdf"',
        'content-length': String(BODY.length),
      });
      // Write half, then destroy the connection: a partial file.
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

  // Point the page's links at the proxy that serves real headers.
  await page.evaluate((origin) => {
    document.getElementById('ok').href = origin + '/file';
    document.getElementById('cut').href = origin + '/truncated';
  }, proxyOrigin);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const ok = snap.outline.find((i) => /Download the report/.test(i.name ?? ''));
  const cut = snap.outline.find((i) => /truncated file/.test(i.name ?? ''));
  const noop = snap.outline.find((i) => i.name === 'Just a button');
  assert.ok(ok?.ref && cut?.ref && noop?.ref, 'all three controls have refs');

  // 1. A finished download: filename and real byte count.
  const done = await withCeiling('completed download', 25000, () =>
    swCall(env.sw, 'pageDownload', { tabId, ref: ok.ref, timeoutMs: 10000 }),
  );
  assert.equal(done.ok, true);
  assert.equal(done.state, 'completed');
  assert.equal(done.filename, 'report.pdf', 'the suggested filename from Chrome');
  assert.equal(done.bytes, BODY.length, 'the byte count the server actually sent');
  assert.equal(done.totalBytes, BODY.length);

  // 5. No path claim: this code cannot verify one, so it must not name one.
  assert.equal(done.location, 'browser-default');
  assert.equal(done.path, undefined, 'the result must not invent a path');
  assert.match(done.note, /cannot verify|no way/i);

  // 2. A short transfer is a failure that names both numbers. Chrome calls it canceled.
  await assert.rejects(
    () => withCeiling('truncated download', 25000, () =>
      swCall(env.sw, 'pageDownload', { tabId, ref: cut.ref, timeoutMs: 8000 }),
    ),
    (err) => {
      const message = String(err.message);
      // Measured: Chrome reports a dropped connection as `canceled`, not as a completed
      // transfer with fewer bytes, so both shapes are accepted here - what matters is
      // that it is a failure and that the numbers are named.
      assert.match(message, /partial|canceled|did not finish/i, `says what was wrong: ${message}`);
      assert.match(message, /\d+ of \d+ bytes|\d+ bytes/, 'names how much arrived');
      return true;
    },
  );

  // 4. A control that downloads nothing is refused, and says so.
  const startedAt = Date.now();
  await assert.rejects(
    () => withCeiling('no-op control', 20000, () =>
      swCall(env.sw, 'pageDownload', { tabId, ref: noop.ref, timeoutMs: 1500 }),
    ),
    /Nothing downloaded|did not finish/i,
  );
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 1200 && waited < 12000, `refused on its timeout, waited ${waited}ms`);

  console.log('G-Download:', JSON.stringify({ filename: done.filename, bytes: done.bytes, waited }));
});
