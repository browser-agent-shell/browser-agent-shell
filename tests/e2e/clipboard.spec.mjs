// G-Clipboard - both directions, through the page, and honest about the permission.
//
// Measured: navigator.clipboard.readText() throws NotAllowedError for an origin without
// clipboard-read, even with the tab focused - and an agent cannot grant that permission
// (phase 20 measured that Browser.grantPermissions is not reachable from a tab session). So
// this gate checks both states: the refusal when the origin has not been allowed, and the
// round-trip once it has. A tool that returned "" instead of saying why would look exactly
// like an empty clipboard.
//
// Claims:
//   1. read without the permission is refused, and the message says what to do;
//   2. with the permission, text written by the agent is what the page pastes;
//   3. an oversized write is refused before anything is written, and leaves the clipboard
//      as it was;
//   4. a write with no text is refused rather than writing "undefined".

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>clip page</title></head>
<body><h1>clip page</h1></body></html>`;

test('G-Clipboard: round-trips when allowed, and says why when not', async (t) => {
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
  await swCall(env.sw, 'tabsFocus', { tabId });

  // 1. Without clipboard-read, reading is a refusal that explains itself.
  await assert.rejects(
    () => swCall(env.sw, 'pageClipboard', { tabId, action: 'read' }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /NotAllowedError|could not read/i, `names the failure: ${message}`);
      assert.match(message, /permission|allow|focus/i, 'and says what would fix it');
      return true;
    },
  );

  // 2. Grant it the way a person would (the harness grants it at the browser level), then
  // the round trip has to work - the tool was not broken, only refused.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });

  const text = 'copied by the agent 42';
  const wrote = await swCall(env.sw, 'pageClipboard', { tabId, action: 'write', text });
  assert.equal(wrote.ok, true);
  assert.equal(wrote.chars, text.length);

  const read = await swCall(env.sw, 'pageClipboard', { tabId, action: 'read' });
  assert.equal(read.ok, true);
  assert.equal(read.text, text, 'the same string comes back');

  // 3. The page pastes what the agent wrote - the point of writing it there at all.
  const pasted = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(pasted, text, 'the page sees the same clipboard');

  // An oversized write is refused before anything happens.
  await assert.rejects(
    () => swCall(env.sw, 'pageClipboard', { tabId, action: 'write', text: 'x'.repeat(100_001) }),
    /100000|at most/i,
  );
  const stillThere = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(stillThere, text, 'a refused write does not disturb the clipboard');

  // 4. No text is not an empty string.
  await assert.rejects(
    () => swCall(env.sw, 'pageClipboard', { tabId, action: 'write' }),
    /needs text/i,
  );

  console.log('G-Clipboard:', JSON.stringify({ chars: read.chars, refusedFirst: true }));
});
