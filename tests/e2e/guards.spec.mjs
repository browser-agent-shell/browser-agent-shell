// G-Guards: every tool passes the same guards, declared in one table.
//
//   1. Pause refuses tab management too (tabs_close used to run while paused).
//   2. Paused, reads still run and actions do not.
//   3. A group the person made cannot be renamed; zoom stays in the agent's tab.
//   4. tabs_create makes the new tab the target, and refuses browser pages.
//   5. tabs_list shows only the agent's tabs by default, without the person's tokens.
//   6. With confirmation on, a click by coordinates on "Pay" asks, and a batch step
//      cannot skip the question.
//   7. The target the panel shows follows the tab into a group.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>guards</title>
<style>body{margin:0;font:14px system-ui} #pay{position:absolute;left:100px;top:100px;width:120px;height:40px}</style>
</head><body><h1>guards page</h1><button id="pay">Pay</button>
<script>window.paid=0;document.getElementById('pay').addEventListener('click',()=>{window.paid+=1})</script>
</body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 900, height: 600 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return String(err?.message ?? err);
  }
  return null;
}

test('G-Guards 1+2: paused, tab management and actions are refused, reads run', async (t) => {
  const fx = await setup(t);
  const created = await fx.call('tabsCreate', { url: `${fx.origin}/?mine=1` });
  await fx.call('tabsSelect', fx.tabId);
  await fx.call('pause', { reason: 'test' });
  t.after(() => fx.call('resume').catch(() => {}));

  assert.match((await rejects(fx.call('tabsClose', { tabId: created.tabId }))) ?? 'ran', /PAUSED/);
  assert.match((await rejects(fx.call('zoomPage', { tabId: created.tabId, level: 1.5 }))) ?? 'ran', /PAUSED/);
  assert.match((await rejects(fx.call('pageClick', { tabId: fx.tabId, x: 160, y: 120 }))) ?? 'ran', /PAUSED/);
  assert.equal(await fx.page.evaluate(() => window.paid), 0);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.outline.length > 0, 'a snapshot runs while paused');
  const text = await fx.call('pageGetText', { tabId: fx.tabId });
  assert.match(text.text, /guards page/);
});

test('G-Guards 3: the person’s group cannot be renamed; zoom stays in the agent’s tab', async (t) => {
  const fx = await setup(t);
  const groupId = await fx.sw.evaluate(async (tabId) => {
    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(gid, { title: 'Work' });
    return gid;
  }, fx.tabId);
  const err = await rejects(fx.call('groupUpdate', { tabId: fx.tabId, title: 'Hijacked' }));
  assert.match(err ?? 'ran', /TAB_NOT_OWNED/);
  const title = await fx.sw.evaluate((gid) => chrome.tabGroups.get(gid).then((g) => g.title), groupId);
  assert.equal(title, 'Work');

  const mine = await fx.call('tabsCreate', { url: `${fx.origin}/?zoom=1` });
  await fx.call('zoomPage', { tabId: mine.tabId, level: 1.5 });
  const theirs = await fx.sw.evaluate((tabId) => chrome.tabs.getZoom(tabId), fx.tabId);
  assert.equal(theirs, 1, 'the person’s tab on the same origin keeps its zoom');
});

test('G-Guards 4: tabs_create targets the new tab and refuses browser pages', async (t) => {
  const fx = await setup(t);
  const created = await fx.call('tabsCreate', { url: `${fx.origin}/?new=1` });
  assert.equal(created.target, true);
  await fx.sw.evaluate(
    (tabId) =>
      new Promise((resolve) => {
        const check = () => chrome.tabs.get(tabId).then((tab) => (tab.status === 'complete' ? resolve() : setTimeout(check, 50)));
        check();
      }),
    created.tabId,
  );
  const snap = await fx.call('pageSnapshot', {});
  assert.match(snap.url, /new=1/, 'a call without tabId went to the new tab');
  assert.match((await rejects(fx.call('tabsCreate', { url: 'chrome://settings' }))) ?? 'ran', /PRIVILEGED_PAGE/);
});

test('G-Guards 5: tabs_list shows the agent’s tabs, without the person’s tokens', async (t) => {
  const fx = await setup(t);
  await fx.page.goto(`${fx.url}?token=abc#frag`);
  const mine = await fx.call('tabsCreate', { url: `${fx.origin}/?agent=1` });
  const listed = await fx.call('tabsList', {});
  assert.equal(listed.scope, 'agent');
  assert.ok(listed.tabs.some((tab) => tab.tabId === mine.tabId), 'the agent tab is listed');
  const all = await fx.call('tabsList', { scope: 'all' });
  const text = JSON.stringify([listed, all]);
  assert.ok(!text.includes('token=abc'), `a token from the person’s tab leaked: ${text.slice(0, 300)}`);
  assert.ok(!text.includes('#frag'));
  assert.ok(all.tabs.some((tab) => tab.tabId === fx.tabId && tab.owned === false), 'scope all lists the person’s tab');
});

test('G-Guards 6: with confirmation on, a click by coordinates and a batch step both ask', async (t) => {
  const fx = await setup(t);
  await fx.call('policy.write', { submitConfirm: 'always' });
  t.after(() => fx.call('policy.write', { submitConfirm: 'never' }).catch(() => {}));

  const clicking = fx.call('pageClick', { tabId: fx.tabId, x: 160, y: 120 });
  let pending = [];
  for (let i = 0; i < 40 && pending.length === 0; i++) {
    pending = await fx.call('pendingConfirmList');
    if (!pending.length) await fx.page.waitForTimeout(50);
  }
  assert.equal(pending.length, 1, 'the coordinate click on "Pay" asked');
  await fx.call('answerConfirm', pending[0].id, false);
  assert.match((await rejects(clicking)) ?? 'ran', /NEEDS_CONFIRM/);
  assert.equal(await fx.page.evaluate(() => window.paid), 0);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const pay = snap.outline.find((i) => i.name === 'Pay');
  const batch = fx.call('pageBatch', {
    tabId: fx.tabId,
    actions: [{ tool: 'page_click', args: { ref: pay.ref, confirm: false } }],
  });
  pending = [];
  for (let i = 0; i < 40 && pending.length === 0; i++) {
    pending = await fx.call('pendingConfirmList');
    if (!pending.length) await fx.page.waitForTimeout(50);
  }
  assert.equal(pending.length, 1, 'the batch asked once, despite confirm:false in the step');
  await fx.call('answerConfirm', pending[0].id, true);
  const out = await batch;
  assert.equal(out.results?.[0]?.ok, true, JSON.stringify(out));
  assert.equal(await fx.page.evaluate(() => window.paid), 1, 'clicked exactly once, with no second question');
});

test('G-Guards 7: the target the panel shows follows the tab into a group', async (t) => {
  const fx = await setup(t);
  const before = await fx.call('status');
  assert.ok(!(before.target?.groupId >= 0), 'starts ungrouped');
  await fx.sw.evaluate(async (tabId) => {
    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(gid, { title: 'Research' });
  }, fx.tabId);
  let target = null;
  for (let i = 0; i < 40; i++) {
    target = (await fx.call('status')).target;
    if (target?.groupTitle === 'Research') break;
    await fx.page.waitForTimeout(50);
  }
  assert.ok(target.groupId >= 0, 'the target knows it is grouped now');
  assert.equal(target.groupTitle, 'Research');
  assert.equal(target.agentGroup, false, 'and that the group is the person’s');
});

test('G-Guards 8: a tab one MCP client opened cannot be closed by another', async (t) => {
  const fx = await setup(t);
  const asClient = (clientId, fn, args) =>
    fx.sw.evaluate(({ clientId, fn, args }) => globalThis.__agentShell.debug.asClient(clientId, fn, args), { clientId, fn, args });
  const created = await asClient('client-a', 'tabsCreate', { url: `${fx.origin}/?a=1` });
  const err = await rejects(asClient('client-b', 'tabsClose', { tabId: created.tabId }));
  assert.match(err ?? 'ran', /TAB_NOT_OWNED/);
  const closed = await asClient('client-a', 'tabsClose', { tabId: created.tabId });
  assert.ok(closed, 'the client that opened it can close it');
});
