// G-Permission - the honest answer instead of a silent nothing.
//
// Measured in the phase-20 spike: Browser.grantPermissions and Browser.setPermission both
// answer `'wasn't found'` on a debugger session attached to a tab. There is no other CDP door
// to a site permission, and the extension's own permissions API covers extension
// permissions, not site ones.
//
// The plan allowed two outcomes and said the gate must test whichever was chosen. This is
// the one that happened. A tool that quietly returned ok would leave an agent waiting for a
// geolocation promise that can never resolve, which is worse than a refusal.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>perm</title></head>
<body><h1>perm</h1></body></html>`;

test('G-Permission: granting says it cannot, and why, instead of pretending', async (t) => {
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

  // 1. A known permission: UNSUPPORTED, with the reason and what to do instead.
  const result = await swCall(env.sw, 'pagePermission', { tabId, permission: 'geolocation' });
  assert.equal(result.ok, false, 'it does not claim success');
  assert.equal(result.code, 'UNSUPPORTED');
  assert.equal(result.permission, 'geolocation');
  assert.match(result.message, /browser-level|no way/i, 'explains why');
  assert.match(result.message, /allow it once in the page|person has to/i, 'and what to do instead');

  // 2. A permission outside the closed list is refused before anything else.
  await assert.rejects(
    () => swCall(env.sw, 'pagePermission', { tabId, permission: 'serial' }),
    /Unknown permission|enum/i,
  );

  // 3. The page is untouched: a refusal must not leave anything armed.
  const after = await page.evaluate(() => document.title);
  assert.equal(after, 'perm');
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  assert.ok(snap.outline.some((i) => i.name === 'perm'), 'the page is still readable afterwards');

  // 4. The refusal is logged as a refusal, so the panel shows it.
  const entries = await swCall(env.sw, 'log');
  const attempts = entries.filter((e) => e.tool === 'page_permission');
  assert.ok(attempts.length > 0, 'the attempt is logged');
  assert.ok(attempts.some((e) => e.unsupported === true), 'and marked unsupported');

  console.log('G-Permission:', JSON.stringify({ code: result.code, logged: attempts.length }));
});
