// G-Focus (forward direction) - a tab only comes to the front when a call asks for it.
//
// The existing focus.spec.mjs proves the safety half: working on a background tab
// never moves the person's viewport. This gate proves the other half, which used to
// be missing entirely: when the person asks to *watch*, the agent can bring the tab
// forward - without opening a duplicate tab and without reloading the page.
//
// Three claims:
//   1. tabs_focus makes the named tab the active one;
//   2. the page in that tab is the same document, not a reload;
//   3. the tab the person was looking at is left alone until the focus call.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>focus target</title>
<style>body{margin:0;font:14px system-ui}input{position:absolute;left:120px;top:160px;width:240px;padding:6px}
#mark{position:absolute;left:120px;top:220px}</style></head><body>
<h1 style="margin:12px">focus target</h1>
<input id="q" name="q" placeholder="Type here">
<div id="mark">fresh</div>
<script>
  // A value on the JS side that a reload would erase: this is how claim 2 is measured.
  document.getElementById('mark').textContent = 'loaded ' + Math.random();
</script></body></html>`;

test('G-Focus: tabs_focus brings the named tab forward without reloading it', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // The tab the agent wants to show, and the tab the person is looking at.
  const agentTab = await env.newPage(server.url);
  const personTab = await env.newPage(server.url);
  await personTab.bringToFront();
  await personTab.waitForTimeout(200);

  const tabIds = await env.sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.map((tb) => ({ id: tb.id, url: tb.url, active: tb.active }));
  });
  const agentTabId = tabIds.find((tb) => tb.url === server.url && !tb.active)?.id
    ?? tabIds.filter((tb) => tb.url === server.url).at(-1)?.id;
  assert.ok(agentTabId, 'the extension sees the agent tab');

  const frontBefore = await env.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id ?? null;
  });
  assert.notEqual(frontBefore, agentTabId, 'the agent tab starts in the background');

  // A page-side value that only survives if the document is the same one afterwards.
  const markBefore = await agentTab.evaluate(() => document.getElementById('mark').textContent);

  // The kill switch covers this tool like every other action: focusing is an action
  // on what the person is forced to look at, so Pause must hold here too.
  await swCall(env.sw, 'pause', { reason: 'gate' });
  await assert.rejects(
    () => swCall(env.sw, 'tabsFocus', { tabId: agentTabId }),
    /PAUSED|Paused/,
    'tabs_focus is refused while the agent is paused',
  );
  await swCall(env.sw, 'resume');

  const result = await swCall(env.sw, 'tabsFocus', { tabId: agentTabId });
  assert.equal(result.tabId, agentTabId);
  assert.equal(result.active, true, 'the extension reports the tab as active');

  const frontAfter = await env.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id ?? null;
  });
  assert.equal(frontAfter, agentTabId, 'the named tab is now the front one');

  const markAfter = await agentTab.evaluate(() => document.getElementById('mark').textContent);
  assert.equal(markAfter, markBefore, 'the same document: focusing is not a reload');

  console.log('G-Focus forward:', JSON.stringify({ frontBefore, frontAfter, reloaded: markAfter !== markBefore }));
});
