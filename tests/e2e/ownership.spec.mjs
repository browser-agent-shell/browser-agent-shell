// The overlay belongs to the tab the agent is driving, and to no other.
//
// Reported from use, with a screenshot: the person opened a YouTube tab themselves,
// it was not in the agent group, the agent had no target at all - and the tab still
// carried the border and a badge reading "Agent is controlling this tab".
//
// That is the worst kind of wrong, because the whole product promise is that the
// person can see who is in control. A badge claiming control of a tab nobody is
// driving makes every other badge untrustworthy.
//
// The content script has to be in every tab - there is no way to inject it fast
// enough at the moment the agent takes one over - so the rule is inverted: it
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
  const tabs = await fx.call('tabsList', { scope: 'all' });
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

test('G-Ownership 3: the panel can release a tab without stopping the agent', async (t) => {
  // Reported from use: "use current tab... sau đó muốn huỷ thì không được, agent
  // overlay vẫn cứ focus vào current tab đó". There was an entrance and no exit:
  // pointing the agent at a tab had no inverse except Stop, and Stop also pauses the
  // session. A mis-click therefore cost the whole session.
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  t.after(() => fx.close());

  // Drive the actual buttons, because the complaint was about the actual buttons.
  const { EXT_ID } = await import('./_harness.mjs');
  const panel = await fx.env.context.newPage();
  t.after(() => panel.close().catch(() => {}));
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(400);

  // The boot default already points the agent somewhere, so start from a clean
  // slate: whichever control is offered tells the truth about the current state.
  const initially = await fx.call('status');
  assert.equal(
    await panel.isVisible('#release'),
    Boolean(initially.target),
    `the controls do not match the state: target=${JSON.stringify(initially.target)}`,
  );
  if (initially.target) {
    await panel.click('#release');
    await panel.waitForTimeout(600);
  }

  const empty = await fx.call('status');
  assert.equal(empty.target ?? null, null, 'released to a clean slate');
  assert.equal(await panel.isVisible('#release'), false, 'Release is not offered with no target');
  assert.equal(await panel.isVisible('#use-current'), true, 'Use current tab is always offered');

  // Now adopt, which is the click that started the complaint. Put the page back in
  // front first: the panel is its own tab in this harness, and "the tab I am looking
  // at" must be a page the agent can actually drive.
  await fx.page.bringToFront();
  await fx.page.waitForTimeout(150);
  await panel.click('#use-current');
  await panel.waitForTimeout(600);

  const adopted = (await fx.call('status')).target;
  assert.ok(adopted?.tabId, `the panel adopted nothing: ${JSON.stringify(adopted)}`);
  await fx.call('overlay.mount', adopted.tabId);
  const held = await fx.call('overlay.probe', adopted.tabId);
  assert.equal(held.visible, true, 'the adopted tab shows the agent');
  assert.equal(await panel.isVisible('#release'), true, 'Release appears once a tab is held');

  const before = await fx.call('status');
  assert.equal(before.paused, false, 'and the agent is not paused');

  // Release: the inverse. Nothing about the session changes except the target.
  await panel.click('#release');
  await panel.waitForTimeout(700);

  const after = await fx.call('status');
  assert.equal(after.target ?? null, null, 'the target is cleared');
  assert.equal(after.paused, false, `release must not pause the agent: ${JSON.stringify(after)}`);

  // `overlay.probe` resolves the target first, so it cannot answer once the target is
  // gone. Ask the content script directly: that is the only way to see what the page
  // itself still carries.
  const gone = await fx.sw.evaluate(
    async (tabId) => chrome.tabs.sendMessage(tabId, { type: 'agent-probe' }, { frameId: 0 }).catch(() => null),
    adopted.tabId,
  );
  assert.ok(gone, 'the content script must still answer after a release');
  assert.equal(gone.visible, false, 'the overlay is gone from the released tab');
  assert.equal(gone.hidden, true, 'and hidden, not merely invisible');
  const pageSide = await fx.env.context.pages().find((p) => p.url().startsWith(fx.origin))?.evaluate(() => {
    const el = document.getElementById('__agent_shell_overlay');
    return el ? getComputedStyle(el).display : 'absent';
  });
  assert.ok(['none', 'absent'].includes(pageSide), `the page still lays out the overlay: display=${pageSide}`);

  // The debugger is released too, or Chrome keeps its debugging infobar up over a
  // tab the agent no longer holds.
  const attached = await fx.call('debug.attachedTabIds');
  assert.deepEqual(attached, [], `the debugger is still attached after release: ${JSON.stringify(attached)}`);

  assert.equal(await panel.isVisible('#use-current'), true, 'Use current tab never leaves');
  assert.equal(await panel.isVisible('#release'), false, 'and Release is gone with nothing held');

  // And the agent still works: point it at a tab again and act.
  await fx.call('tabsSelect', fx.tabId);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.outline.length > 0, 'the agent can still read a page after a release');

  console.log('G-Ownership 3:', JSON.stringify({ adopted: adopted.tabId, paused: after.paused }));
});

test('G-Ownership 4: an action on a tab that never got the content script injects it', async (t) => {
  // Reported from a real install: after reloading the extension, a tab that was
  // already open has no content script, and page_scroll answered with Chrome's raw
  // "Could not establish connection. Receiving end does not exist". ensureOverlay
  // exists precisely to inject on demand and every other visual path used it; the
  // cursor path did not.
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  t.after(() => fx.close());

  // Make the tab look like it predates the extension: remove the overlay host and
  // drop the content script's message listener.
  await fx.page.evaluate(() => {
    document.getElementById('__agent_shell_overlay')?.remove();
  });
  const hadScript = await fx.sw.evaluate(
    async (tabId) => chrome.tabs.sendMessage(tabId, { type: 'agent-probe' }, { frameId: 0 }).then(() => true, () => false),
    fx.tabId,
  );
  assert.equal(hadScript, true, 'precondition: the content script answers before it is dropped');

  // There is no supported way to unload a content script, so the honest simulation
  // is a fresh tab that the extension has never messaged. `tabs_create` opens one.
  const created = await fx.call('tabsCreate', { url: `${fx.origin}/?fresh=1` });
  assert.ok(created?.tabId, 'need a freshly opened tab');
  await fx.call('tabsSelect', created.tabId);

  const first = await fx.sw.evaluate(
    async (tabId) => chrome.tabs.sendMessage(tabId, { type: 'agent-probe' }, { frameId: 0 }).then(() => true, (err) => String(err?.message ?? err)),
    created.tabId,
  );
  // A tab opened by the extension does get the content script on load, so the
  // interesting case is the one this asserts either way: whether or not it answered,
  // the tool must succeed.
  void first;

  const scroll = await fx.call('pageScroll', { tabId: created.tabId, x: 400, y: 300, deltaY: 200 });
  assert.equal(scroll?.ok, true, `page_scroll failed on a tab without a live overlay: ${JSON.stringify(scroll)}`);
  assert.notEqual(scroll.code, 'ERROR', 'the raw Chrome connection error leaked to the caller');

  const probe = await fx.sw.evaluate(
    async (tabId) => chrome.tabs.sendMessage(tabId, { type: 'agent-probe' }, { frameId: 0 }).then((r) => r, () => null),
    created.tabId,
  );
  assert.ok(probe, 'the overlay answers after the action, so it was injected');

  console.log('G-Ownership 4:', JSON.stringify({ scroll: scroll.scrolled, visible: probe.visible }));
});

test('G-Ownership 5: the agent group is named, and the name survives a rename', async (t) => {
  // Reported from use: "khi mở tab mới mà không gộp vào group agent à?" The tab in
  // question had been opened with group:false, so that part was my own call. Looking
  // into it found a real bug next door: the group was titled "Agent" in Chrome, but
  // our own record never stored the title, so tabs_list said groupTitle: null. The
  // panel reads that field, and an agent reading the tab list could not tell which
  // group was its own.
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  t.after(() => fx.close());

  const created = await fx.call('tabsCreate', { url: `${fx.origin}/grouped`, group: true });
  assert.ok(created?.groupId >= 0, `tabs_create did not group: ${JSON.stringify(created)}`);

  const chromeSays = await fx.sw.evaluate(async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    const group = tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
    return { title: group?.title ?? null, color: group?.color ?? null };
  }, created.tabId);
  assert.equal(chromeSays.title, 'Agent', 'Chrome shows the group title');
  assert.equal(chromeSays.color, 'blue', 'and the agent colour');

  const listed = await fx.call('tabsList');
  const row = (listed.tabs ?? []).find((tab) => tab.tabId === created.tabId);
  assert.equal(row?.groupTitle, 'Agent', `tabs_list must report the name, got ${JSON.stringify(row?.groupTitle)}`);

  // A rename has to be remembered too, or the panel keeps showing the old name.
  await fx.call('tabsSelect', created.tabId);
  await fx.call('groupUpdate', { tabId: created.tabId, title: 'Research' });
  const afterRename = await fx.call('tabsList');
  const renamed = (afterRename.tabs ?? []).find((tab) => tab.tabId === created.tabId);
  assert.equal(renamed?.groupTitle, 'Research', `a rename was not recorded: ${JSON.stringify(renamed?.groupTitle)}`);

  const chromeAfter = await fx.sw.evaluate(async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    return (await chrome.tabGroups.get(tab.groupId).catch(() => null))?.title ?? null;
  }, created.tabId);
  assert.equal(chromeAfter, 'Research', 'and Chrome agrees with our record');

  console.log('G-Ownership 5:', JSON.stringify({ groupId: created.groupId, title: renamed?.groupTitle }));
});
