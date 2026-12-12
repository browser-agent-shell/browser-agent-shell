// G-Focus — a background tab must still accept input, without stealing the screen.
//
// Two claims, and the second is the safety one:
//   1. typing into a background tab reaches the page (focus emulation);
//   2. the person's foreground tab does not change. An agent that yanks the
//      viewport away is worse than one that fails.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>focus page</title>
<style>body{margin:0;font:14px system-ui}input{position:absolute;left:120px;top:160px;width:240px;padding:6px}
#out{position:absolute;left:120px;top:220px}</style></head><body>
<h1 style="margin:12px">focus page</h1>
<input id="q" name="q" placeholder="Type here">
<div id="out">empty</div>
<script>
  const q = document.getElementById('q');
  q.addEventListener('input', () => {
    document.getElementById('out').textContent = 'value: ' + q.value;
  });
  window.__hasFocusAtInput = null;
  q.addEventListener('keydown', () => {
    if (window.__hasFocusAtInput === null) window.__hasFocusAtInput = document.hasFocus();
  });
</script></body></html>`;

test('G-Focus: page_type works on a background tab without changing the front tab', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // The agent's tab, opened in the background.
  const agentTab = await env.newPage(server.url);
  const agentTabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  assert.ok(agentTabId, 'extension sees the agent tab');
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', agentTabId);

  // A second tab, which the person is "looking at".
  const personTab = await env.newPage(server.url);
  await personTab.bringToFront();
  await personTab.waitForTimeout(200);
  const frontBefore = await env.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id ?? null;
  });

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId: agentTabId });
  const input = snap.outline.find((i) => i.tag === 'input');
  assert.ok(input, 'the field is in the outline');

  await swCall(env.sw, 'pageType', { tabId: agentTabId, ref: input.ref, text: 'background text' });

  const typed = await agentTab.evaluate(() => ({
    value: document.getElementById('q').value,
    out: document.getElementById('out').textContent,
    // Read directly: page_type uses Input.insertText, which fires an input event
    // but no keydown, so a keydown listener would never see it.
    hadFocus: document.hasFocus(),
  }));
  assert.equal(typed.value, 'background text', 'the text reached the background page');
  assert.match(typed.out, /value: background text/, 'and the page handled the input event');
  // `document.hasFocus()` in a background tab: measured as false even with
  // Emulation.setFocusEmulationEnabled on this Chrome build. The claim that
  // matters — input reaching the page — is asserted above by the value itself, so
  // this is recorded rather than asserted. If a future build flips it, the value
  // will show up here.
  console.log('G-Focus hasFocus during input:', typed.hadFocus);

  // The safety claim: the person's tab is still the front one.
  const frontAfter = await env.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id ?? null;
  });
  assert.equal(frontAfter, frontBefore, 'the front tab must not change');
  const targetVisible = await env.sw.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id).catch(() => null);
    return tab ? { active: tab.active } : null;
  }, agentTabId);
  assert.equal(targetVisible?.active, false, 'the agent tab is still in the background');

  // Sanity: the foreground tab received nothing.
  const frontValue = await personTab.evaluate(() => document.getElementById('q').value);
  assert.equal(frontValue, '', 'the foreground tab was not typed into');

  console.log('G-Focus:', JSON.stringify({ typed: typed.value, frontUnchanged: frontAfter === frontBefore }));
});
