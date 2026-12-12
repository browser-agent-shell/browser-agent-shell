// Origin grants: the extension's own gate on top of Chrome's host permission.
//
// Honest scope, asserted rather than described: Chrome reports every origin as
// granted because the manifest declares <all_urls> (the debugger needs it), so
// chrome.permissions.request is a no-op here. What this gate proves is the part
// the extension controls - an ungranted origin is refused, granting lets it
// through, forgetting refuses it again immediately.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>grant</title></head>
<body><h1>grant page</h1><button id="b">Press</button>
<script>window.__clicks=0;document.getElementById('b').addEventListener('click',()=>window.__clicks++)</script>
</body></html>`;

function parentPage(origin) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>frame parent</title></head>
<body><h1>parent at ${origin}</h1>
<iframe id="child" src="/child.html" width="400" height="200"></iframe></body></html>`;
}

test('G-Grant: an ungranted origin is refused, granted it works, forgotten it refuses again', async (t) => {
  const server = await startServer((req) =>
    req.url?.startsWith('/child')
      ? `<!doctype html><html><body><button id="inner">Inner</button></body></html>`
      : PAGE,
  );
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(server.url);
  await page.bringToFront();
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => (tab.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  assert.ok(tabId, 'extension sees the test tab');

  // This gate is about the *strict* path: it must still exist and still refuse.
  // The default is now auto-allow for the session (extension/src/policy.js); the
  // strict mode is what a cautious person turns on, so it gets its own coverage.
  await swCall(env.sw, 'policy.write', { originAutoAllow: false });

  // Make sure nothing is granted for this origin, then ask for a snapshot.
  await swCall(env.sw, 'forget', server.origin).catch(() => {});
  await swCall(env.sw, 'tabsSelect', tabId);

  let refused = null;
  try {
    await swCall(env.sw, 'pageSnapshot', { tabId });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'an ungranted origin must be refused');
  assert.match(String(refused.message), /ORIGIN_NOT_GRANTED/, `unexpected refusal: ${refused.message}`);

  // The refusal must surface as a pending request so the panel can ask.
  const pending = await env.sw.evaluate(async () => chrome.storage.session.get('cas.pendingGrant'));
  assert.ok(pending['cas.pendingGrant'], 'the refusal must leave a pending grant request for the panel');
  assert.equal(pending['cas.pendingGrant'].origin, server.origin);

  // Grant for this session: the same call now works.
  await swCall(env.sw, 'grant', server.origin, { scope: 'session' });
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  assert.ok(snap.outline.length > 0, 'after granting, the snapshot works');

  const after = await env.sw.evaluate(async () => chrome.storage.session.get('cas.pendingGrant'));
  assert.equal(after['cas.pendingGrant'], undefined, 'granting clears the pending request');

  const snap2 = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap2.outline.find((i) => i.role === 'button');
  await swCall(env.sw, 'pageClick', { tabId, ref: button.ref });
  assert.equal(await page.evaluate(() => window.__clicks), 1, 'actions work while granted');

  // Forget: the very next action is refused again.
  await swCall(env.sw, 'forget', server.origin);
  const grants = await swCall(env.sw, 'listGrants');
  assert.equal(grants[server.origin], undefined, 'the grant is gone from the list');

  let refusedAgain = null;
  try {
    await swCall(env.sw, 'pageSnapshot', { tabId });
  } catch (err) {
    refusedAgain = err;
  }
  assert.ok(refusedAgain, 'after forgetting, the origin is refused again immediately');
  assert.match(String(refusedAgain.message), /ORIGIN_NOT_GRANTED/);
});

test('G-Grant: grant scope is recorded, and a frame origin is reported separately', async (t) => {
  const server = await startServer((req) =>
    req.url?.startsWith('/child')
      ? `<!doctype html><html><body><button id="inner">Inner</button></body></html>`
      : parentPage('127.0.0.1'),
  );
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(server.url);
  await page.bringToFront();
  await page.waitForTimeout(300);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => (tab.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  await swCall(env.sw, 'grant', server.origin, { scope: 'always' });
  const grants = await swCall(env.sw, 'listGrants');
  assert.equal(grants[server.origin].scope, 'always', 'the scope is not silently downgraded');

  const frames = await swCall(env.sw, 'pageFrames', { tabId });
  assert.ok(frames.frames.length >= 2, `expected a child frame, saw ${frames.frames.length}`);
  const child = frames.frames.find((f) => f.frameId !== 0);
  assert.ok(child, 'the child frame is listed');
  assert.ok(child.origin, 'each frame reports its own origin');

  // Chrome-side truth: the extension holds <all_urls>, which is why the origin
  // gate above is the extension's own and not a Chrome prompt.
  const chromeGrants = await env.sw.evaluate(
    async (origin) => chrome.permissions.contains({ origins: [`${origin}/*`] }),
    server.origin,
  );
  assert.equal(chromeGrants, true, 'Chrome already grants the origin through <all_urls> - documented, not hidden');
  console.log('G-Grant:', JSON.stringify({ frames: frames.frames.length, chromeHostPermission: chromeGrants }));
});
