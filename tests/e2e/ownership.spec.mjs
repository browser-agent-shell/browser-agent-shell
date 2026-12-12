// The overlay belongs to the tab the agent is driving, and to no other.
//
// Reported from use, with a screenshot: the person opened a YouTube tab themselves,
// it was not in the agent group, the agent had no target at all — and the tab still
// carried the border and a badge reading "Agent is controlling this tab".
//
// That is the worst kind of wrong, because the whole product promise is that the
// person can see who is in control. A badge claiming control of a tab nobody is
// driving makes every other badge untrustworthy.
//
// The content script has to be in every tab — there is no way to inject it fast
// enough at the moment the agent takes one over — so the rule is inverted: it
// starts invisible, and only the service worker can show it.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ownership</title>
<style>html,body{margin:0;font:14px system-ui}</style></head>
<body><h1>An ordinary page</h1><button>Press me</button></body></html>`;

test('G-Ownership 1: a tab the agent has no target on draws nothing', async (t) => {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  t.after(() => fx.close());

  // A second tab the person opened: not owned, not the target.
  const other = await fx.env.context.newPage();
  await other.goto(fx.url);
  await other.waitForLoadState('domcontentloaded');
  const otherId = await fx.sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => tab.url === url && tab.id !== undefined)?.id ?? null;
  }, fx.url);

  // The fixture already pointed the agent at its own tab; move it elsewhere so the
  // "other" tab is definitely not the target either.
  const tabs = await fx.call('tabsList');
  const bystander = tabs.tabs.find((tab) => tab.tabId !== fx.tabId);
  assert.ok(bystander, 'need a second tab for this gate');

  // Let the content script announce itself the way a real page load does.
  await other.evaluate(() => document.title).catch(() => {});
  await other.waitForTimeout(300);

  // Probe from inside that tab: what does a person standing on it actually see?
  const seen = await other.evaluate(() => {
    const host = document.getElementById('__agent_shell_overlay');
    if (!host) return { present: false };
    return {
      present: true,
      ariaHidden: host.getAttribute('aria-hidden'),
      // The shadow root is closed, so the only honest read from the page is the
      // host's own layout: display:none removes it from rendering entirely.
      display: getComputedStyle(host).display,
      box: (() => {
        const r = host.getBoundingClientRect();
        return { w: r.width, h: r.height };
      })(),
    };
  });

  if (seen.present) {
    const hidden = seen.display === 'none' || seen.box.w === 0 || seen.box.h === 0;
    assert.ok(
      hidden,
      `a tab with no agent target is still drawing the overlay: ${JSON.stringify(seen)}`,
    );
  }

  console.log('G-Ownership 1:', JSON.stringify({ otherId, bystander: bystander.tabId, seen }));
  await other.close();
});

test('G-Ownership 2: the target tab does draw it, and stop() takes it away', async (t) => {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  t.after(() => fx.close());

  await fx.call('overlay.mount', fx.tabId);
  const on = await fx.call('overlay.probe', fx.tabId);
  assert.equal(on.visible, true, 'the target tab must show the agent');
  assert.equal(on.hidden, false, 'and not be hidden');

  // Stop is the person saying "you are done here". Everything must agree: the
  // badge, the border, the target, the debugger attachment.
  await fx.call('stop');
  await fx.page.waitForTimeout(200);

  const off = await fx.call('overlay.probe', fx.tabId);
  assert.equal(off.visible, false, `overlay still visible after stop: ${JSON.stringify({ visible: off.visible, hidden: off.hidden })}`);

  const status = await fx.call('status');
  assert.equal(status.target?.tabId ?? null, null, 'the target must be cleared, or the next call acts on a tab the person released');

  // Chrome shows "an extension started debugging this browser" for as long as any
  // attachment exists. Stopping has to release it, or the person keeps a banner
  // about an agent that is no longer doing anything.
  const attached = await fx.call('debug.attachedTabIds');
  assert.deepEqual(attached, [], `the debugger is still attached after stop: ${JSON.stringify(attached)}`);

  console.log('G-Ownership 2:', JSON.stringify({ after: { visible: off.visible }, target: status.target ?? null, attached }));
});
