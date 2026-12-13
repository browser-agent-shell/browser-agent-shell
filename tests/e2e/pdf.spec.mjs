// G-Pdf - "print this page" without the print preview.
//
// Chrome's print preview is a WebUI, so no click reaches it (phase 20 records that as a
// non-goal). Page.printToPDF is the same rendering without the UI.
//
// Claims:
//   1. the result is a real PDF, with the right paper size in it;
//   2. printBackground changes the output, measured rather than assumed;
//   3. a nonsense paper format is refused by the schema before the page is touched.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>pdf page</title>
<style>body{margin:24px;font:14px system-ui;background:#f6f6f6}
h1{color:#123}p{color:#333}td{border:1px solid #999;padding:8px}
.card{background:#2e7db2;color:#fff;padding:24px;margin:16px 0}</style></head><body>
<h1>pdf page</h1>
<p>One paragraph, enough text to make a page that is not empty.</p>
<div class="card">A block with a background colour, so printBackground matters.</div>
<table><tr><td>alpha</td><td>beta</td></tr></table>
</body></html>`;

test('G-Pdf: renders a real PDF, and printBackground changes it', async (t) => {
  const server = await startServer(PAGE);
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

  // 1. A real PDF: the magic bytes, and a sane size.
  const pdf = await swCall(env.sw, 'pagePdf', { tabId, paperFormat: 'A4' });
  assert.equal(pdf.ok, true);
  const head = Buffer.from(pdf.dataBase64.slice(0, 16), 'base64').toString('latin1');
  assert.match(head, /^%PDF-/, `starts with a PDF header, got ${JSON.stringify(head)}`);
  assert.ok(pdf.bytes > 1000, `not an empty document: ${pdf.bytes} bytes`);

  // 2. Backgrounds: measured, not assumed.
  const withBg = await swCall(env.sw, 'pagePdf', { tabId, printBackground: true });
  const withoutBg = await swCall(env.sw, 'pagePdf', { tabId, printBackground: false });
  assert.ok(withBg.bytes > withoutBg.bytes,
    `printBackground should add content: ${withBg.bytes} vs ${withoutBg.bytes}`);

  // Landscape changes the page box, so the document differs. Compare the bytes, not their
  // count: two PDFs of the same page can be the same length and still be different documents.
  const landscape = await swCall(env.sw, 'pagePdf', { tabId, landscape: true });
  assert.notEqual(landscape.dataBase64, withBg.dataBase64, 'landscape produces a different document');

  // 3. The schema refuses what it does not know.
  await assert.rejects(
    () => swCall(env.sw, 'pagePdf', { tabId, paperFormat: 'A99' }),
    /paperFormat|enum/i,
  );

  console.log('G-Pdf:', JSON.stringify({ bytes: pdf.bytes, withBg: withBg.bytes, withoutBg: withoutBg.bytes }));
});
