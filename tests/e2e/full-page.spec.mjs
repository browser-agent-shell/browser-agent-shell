// G-FullPage / G-Pdf / G-Clipboard - capture and clipboard.
//
// capture.js had no captureBeyondViewport, so a 3000px page came back as a 720px image and
// the layout below the fold was invisible. There was no PDF at all (print preview is a
// WebUI, which is why phase 20 does not try to drive it), and no clipboard tool - the panel
// can copy an install command, but the agent could neither read what the person had copied
// nor put something on the clipboard for them.
//
// Claims:
//   1. fullPage captures the whole document, not the viewport;
//   2. an absurdly tall page is refused with its measurement, not attempted;
//   3. ref + fullPage together is refused (a clipped element is not "the whole page");
//   4. page_pdf returns a real PDF, and printBackground changes it;
//   5. clipboard write then read round-trips, and read comes back wrapped as untrusted data.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';
import { decodePng } from './_png.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>capture page</title>
<style>body{margin:0;font:14px system-ui}
#tall{height:3000px;background:linear-gradient(#fff,#333)}
#mark{position:absolute;left:20px;top:2800px;font:20px system-ui}
table{border-collapse:collapse}td{border:1px solid #999;padding:6px}</style></head><body>
<h1 style="margin:16px">capture page</h1>
<div id="tall">a very tall column</div>
<div id="mark">bottom of the page</div>
<table><tr><td>alpha</td><td>beta</td></tr><tr><td>gamma</td><td>delta</td></tr></table>
<button id="btn" style="position:absolute;left:20px;top:60px">A real control</button>
</body></html>`;

test('G-FullPage: captures the whole document, and refuses what it cannot do', async (t) => {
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

  const viewport = await swCall(env.sw, 'pageScreenshot', { tabId });
  const tall = await swCall(env.sw, 'pageScreenshot', { tabId, fullPage: true });

  // 1. The whole document, not the window.
  assert.ok(tall.pixelHeight > viewport.pixelHeight * 2,
    `full page is taller than the viewport: ${tall.pixelHeight} vs ${viewport.pixelHeight}`);
  assert.ok(tall.pixelHeight >= 3000, `covers the 3000px column: ${tall.pixelHeight}px`);
  assert.equal(tall.fullPage, true);

  // 3. A clipped element and "the whole page" are different things.
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  // A ref has to be an actual control: only interactive elements get one, which is why a
  // text row cannot be used here.
  const control = snap.outline.find((i) => i.name === 'A real control');
  assert.ok(control?.ref, 'the button has a ref');
  await assert.rejects(
    () => swCall(env.sw, 'pageScreenshot', { tabId, ref: control.ref, fullPage: true }),
    /ref|element|whole page/i,
  );

  // 2. An absurd page is refused with its measurement.
  await page.evaluate(() => { document.getElementById('tall').style.height = '26000px'; });
  await assert.rejects(
    () => swCall(env.sw, 'pageScreenshot', { tabId, fullPage: true }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /20000|too tall|height/i, `names the limit: ${message}`);
      assert.match(message, /26000|\d{5}/, 'and the measurement');
      return true;
    },
  );

  console.log('G-FullPage:', JSON.stringify({ viewport: viewport.pixelHeight, full: tall.pixelHeight }));
});

test('G-ShotScrolled: a ref screenshot on a scrolled page shows that element', async (t) => {
  const html = `<!doctype html><html><head><style>body{margin:0}
    #blue{position:absolute;left:20px;top:40px;width:120px;height:60px;background:#0000ff}
    #red{position:absolute;left:20px;top:1000px;width:120px;height:60px;background:#ff0000}
    #pad{height:3000px}</style></head><body><div id="pad"></div>
    <button id="blue" aria-label="Blue"></button><button id="red" aria-label="Red"></button></body></html>`;
  const server = await startServer(html);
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

  await page.evaluate(() => window.scrollTo(0, 950));
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const red = snap.outline.find((i) => i.name === 'Red');
  assert.ok(red?.ref, 'the red button has a ref');
  const shot = await swCall(env.sw, 'pageScreenshot', { tabId, ref: red.ref, format: 'png' });
  const png = decodePng(shot.dataBase64);
  const px = png.at(Math.floor(png.width / 2), Math.floor(png.height / 2));
  assert.ok(px.r > 200 && px.g < 60 && px.b < 60, `the middle pixel is red: ${JSON.stringify(px)}`);
});
