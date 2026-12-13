// Phase 00 smoke gate: proves the harness can launch Chrome, load the unpacked
// extension, attach chrome.debugger and read the extension's own log.
//
// Kept as the fastest possible check that the plumbing works: if this fails,
// every other gate is failing for an infrastructure reason, not a product one.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chromeVersion,
  launchWithExtension,
  readSwLog,
  startServer,
  swCall,
} from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>smoke</title><style>body{margin:0;font:14px system-ui}</style></head>
<body><h1 id="h">browser-agent-shell smoke</h1><button id="b">press me</button></body></html>`;

test('smoke: extension loads, debugger attaches, five moves dispatched', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
  });

  if (!env.sw) {
    assert.fail(
      `extension did not register a service worker (${chromeVersion(env.executablePath)}): ` +
        `${env.extensionLoadError ?? 'unknown reason'}\n${env.stderrTail()}`,
    );
  }

  const page = await env.newPage(server.url);
  await page.bringToFront();
  const tabId = await env.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:*/*' });
    return tab?.id ?? null;
  });
  assert.ok(tabId, 'extension sees the test tab');

  // Attach and dispatch five moves through the product's own debugger layer.
  const attached = await swCall(env.sw, 'debug.attach', tabId);
  assert.equal(attached.attached, true, 'chrome.debugger attached');

  for (let i = 0; i < 5; i++) {
    await swCall(env.sw, 'debug.send', tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 100 + i * 10,
      y: 100,
      button: 'none',
      buttons: 0,
    });
  }

  const log = await readSwLog(env.sw);
  assert.ok(
    log.some((e) => e.step === 'debugger-attached' && e.tabId === tabId),
    'the extension logged the attach in chrome.storage.local',
  );
  assert.ok(!log.some((e) => e.step === 'debugger-error'), 'no attach errors');
  assert.ok(log.some((e) => e.step === 'worker-started'), 'the worker logged its own start');
  console.log('smoke log:', JSON.stringify({ chrome: env.chromeVersion, steps: log.map((e) => e.step).slice(0, 6) }));
});
