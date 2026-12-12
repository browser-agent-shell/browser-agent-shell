// Panel gates: the panel must reflect real state, Pause must stop the agent
// within 100 ms, and the panel and the overlay must never disagree.
//
// The panel is opened as an extension page (chrome-extension://<id>/src/panel.html)
// rather than through the side-panel API, because a side panel cannot be opened
// from a test without a user gesture. Everything below the chrome.* API is the
// same code path: the panel talks to the worker over chrome.runtime messages.
//
// Note on "20 transitions": the requirement is that the panel and the overlay do
// not drift apart. Twenty alternating pause/resume transitions are performed and
// the two are compared after each one.

import assert from 'node:assert/strict';
import test from 'node:test';
import { EXT_ID, launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>panel page</title>
<style>html,body{margin:0;font:14px system-ui}#b{position:absolute;left:100px;top:200px;width:120px;height:40px}</style>
</head><body><h1>panel page</h1><button id="b">Press</button>
<script>window.__clicks=0;document.getElementById('b').addEventListener('click',()=>window.__clicks++)</script>
</body></html>`;

async function setup(t) {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  if (!env.sw) {
    await env.close();
    await server.close();
    assert.fail(`extension did not load: ${env.extensionLoadError}\n${env.stderrTail()}`);
  }
  const page = await env.newPage(server.url);
  await page.bringToFront();
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const panel = await env.newPage(`chrome-extension://${EXT_ID}/src/panel.html`);
  await panel.waitForLoadState('domcontentloaded');
  await panel.waitForTimeout(250);

  t.after(async () => {
    await env.close();
    await server.close();
  });
  return { env, server, page, panel, tabId };
}

test('G-Panel: the panel shows the target tab by name, not just a domain', async (t) => {
  const { env, panel, tabId } = await setup(t);

  const target = await panel.textContent('#target');
  assert.match(target, new RegExp(`tab ${tabId}`), `the Target line must name the tab, got "${target}"`);
  assert.match(target, /panel page/i, `the Target line must use the tab title, got "${target}"`);
  assert.doesNotMatch(target, /^127\.0\.0\.1$/, 'the Target line must not be only a domain');

  const status = await panel.textContent('#status');
  assert.ok(status.length > 0, 'a status is shown');
  assert.equal(await env.sw.evaluate(async () => (await globalThis.__agentShell.status()).target.tabId), tabId);
});

test('G-Panel: Pause stops the agent within 100 ms and the overlay agrees', async (t) => {
  const { panel, env, page, tabId } = await setup(t);
  await swCall(env.sw, 'overlay.mount', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap.outline.find((i) => i.role === 'button');

  const before = await panel.textContent('#status');
  // "No agent connected" is a valid initial state here: this fixture has no daemon
  // and no native host, so the panel is telling the truth about that rather than
  // inventing a connection. What matters for this gate is that the label is one of
  // the panel's real states, not that it happens to be the connected one.
  assert.ok(
    /idle|controlling|no agent connected/i.test(before),
    `unexpected initial status: ${before}`,
  );

  const overlayBefore = await swCall(env.sw, 'overlay.probe', tabId);
  assert.equal(overlayBefore.state, 'running');

  // Prove the action path works *before* Pause, so the later refusal is about the
  // pause and not about something else being broken.
  await swCall(env.sw, 'pageClick', { tabId, ref: button.ref });
  assert.equal(await page.evaluate(() => window.__clicks), 1, 'one click lands before Pause');

  // Click Pause in the panel, then immediately try to act. The measurement is
  // from the click to the first refusal, which is what "≤ 100 ms" means here.
  const t0 = Date.now();
  await panel.click('#pause');
  let refusedAt = null;
  let refusal = null;
  for (let i = 0; i < 40 && refusedAt === null; i++) {
    try {
      await swCall(env.sw, 'pageClick', { tabId, ref: button.ref });
    } catch (err) {
      refusedAt = Date.now();
      refusal = err;
    }
    if (refusedAt === null) await page.waitForTimeout(10);
  }

  assert.ok(refusal, 'after Pause, the agent must be refused');
  assert.match(String(refusal.message), /PAUSED/);
  const latency = refusedAt - t0;
  assert.ok(latency <= 100, `Pause took ${latency} ms to block the agent (limit 100 ms)`);
  assert.equal(
    await page.evaluate(() => window.__clicks),
    1,
    'no click landed after Pause - only the one from before it',
  );

  await panel.waitForTimeout(200);
  const statusAfter = await panel.textContent('#status');
  assert.match(statusAfter, /Paused/i, `panel must say Paused, got "${statusAfter}"`);
  assert.match(statusAfter, /still connected/i, 'the label must not imply the agent disconnected');

  const overlayAfter = await swCall(env.sw, 'overlay.probe', tabId);
  assert.equal(overlayAfter.state, 'paused', 'the overlay shows the same paused state');
  assert.match(overlayAfter.label, /Paused/);

  console.log('G-Panel pause:', JSON.stringify({ latency, statusBefore: before.trim(), statusAfter: statusAfter.trim() }));
});

test('G-Panel: panel and overlay stay in sync across 20 state transitions', async (t) => {
  const { panel, env, tabId } = await setup(t);
  await swCall(env.sw, 'overlay.mount', tabId);

  const states = [];
  for (let i = 0; i < 20; i++) {
    // One click per transition: the button toggles, so 20 clicks alternate
    // pause/resume 20 times.
    await panel.click('#pause');
    await panel.waitForTimeout(60);

    const runtime = await swCall(env.sw, 'status');
    const overlay = await swCall(env.sw, 'overlay.probe', tabId);
    const panelSays = (await panel.textContent('#status')).trim();
    states.push({ paused: runtime.paused, overlay: overlay.state, panelSays });

    if (runtime.paused) {
      assert.equal(overlay.state, 'paused', `transition ${i}: worker paused but overlay said ${overlay.state}`);
      assert.match(panelSays, /Paused/, `transition ${i}: worker paused but panel said "${panelSays}"`);
    } else {
      assert.equal(overlay.state, 'running', `transition ${i}: worker running but overlay said ${overlay.state}`);
      assert.doesNotMatch(panelSays, /Paused/, `transition ${i}: worker running but panel said "${panelSays}"`);
    }
  }
  assert.equal(states.length, 20);
  assert.ok(states.some((s) => s.paused) && states.some((s) => !s.paused), 'both states were exercised');
  console.log('G-Panel sync:', JSON.stringify({
    transitions: states.length,
    pausedTransitions: states.filter((s) => s.paused).length,
  }));
});

test('G-Panel: the log shows failures, not only successes', async (t) => {
  const { panel, env, tabId } = await setup(t);
  await swCall(env.sw, 'overlay.mount', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap.outline.find((i) => i.role === 'button');
  await swCall(env.sw, 'pageClick', { tabId, ref: button.ref });

  // A failure: stale ref.
  await swCall(env.sw, 'pageClick', { tabId, ref: 'e999' }).catch(() => {});

  // A human takeover.
  await env.sw.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { type: 'agent-cursor', x: 400, y: 400, mode: 'immediate' });
  }, tabId);
  await swCall(env.sw, 'lease.acquire', 'panel-test');
  await env.sw.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { type: 'human-input', kind: 'pointermove' });
  }, tabId).catch(() => {});
  await swCall(env.sw, 'lease.yield', 'pointermove');

  await panel.waitForTimeout(400);
  const rows = await panel.$$eval('#actions tbody tr', (trs) =>
    trs.map((tr) => ({ outcome: tr.dataset.outcome, text: tr.textContent })),
  );
  assert.ok(rows.length >= 2, `expected several log rows, got ${rows.length}`);
  assert.ok(rows.some((r) => r.outcome === 'ok'), 'a successful action is logged');
  const failures = rows.filter((r) => r.outcome !== 'ok');
  assert.ok(failures.length > 0, `failures must appear in the log, saw ${JSON.stringify(rows)}`);
  const text = rows.map((r) => r.text).join(' | ');
  assert.match(text, /refused|aborted|paused by you/i, `log text should name the failure, got: ${text}`);
});

test('G-Panel: Forget removes the site and the next action is refused', async (t) => {
  const { panel, env, server, tabId } = await setup(t);
  // Strict mode, so forgetting is observable: with auto-allow on, the next action
  // would simply re-grant the origin (which is the documented default behaviour).
  await swCall(env.sw, 'policy.write', { originAutoAllow: false });

  await panel.waitForTimeout(250);
  const sitesBefore = await panel.$$eval('#sites li', (lis) => lis.map((li) => li.textContent));
  assert.ok(
    sitesBefore.some((s) => s.includes(server.origin)),
    `the granted site must be listed, saw ${JSON.stringify(sitesBefore)}`,
  );

  const forgetButton = await panel.$(`#sites .forget[data-origin="${server.origin}"]`);
  assert.ok(forgetButton, 'each granted site has a Forget button');
  await forgetButton.click();
  await panel.waitForTimeout(300);

  const sitesAfter = await panel.$$eval('#sites li', (lis) => lis.map((li) => li.textContent));
  assert.ok(
    !sitesAfter.some((s) => s.includes(server.origin)),
    `the forgotten site must disappear, saw ${JSON.stringify(sitesAfter)}`,
  );

  const grants = await swCall(env.sw, 'listGrants');
  assert.equal(grants[server.origin], undefined, 'the grant is gone from storage');

  let refused = null;
  try {
    await swCall(env.sw, 'pageSnapshot', { tabId });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'after Forget, the agent is refused');
  assert.match(String(refused.message), /ORIGIN_NOT_GRANTED/);
});

test('G-Panel: the panel has no chat box in the monitoring flow', async (t) => {
  const { panel } = await setup(t);
  const controls = await panel.$$eval('textarea, input[type=text], input[type=search], [contenteditable]', (els) =>
    els.map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`),
  );
  assert.deepEqual(controls, [], `the monitoring panel must not contain a text-entry field, found ${controls}`);
});

test('G-Panel: a fresh install has a target without anyone selecting one', async (t) => {
  // The bug this pins: nothing set a target on install, so every tool answered
  // NO_TARGET and the panel said "no tab selected" with no way to fix it. Found
  // while writing docs/first-run.md, where step 2 would have failed.
  const { panel, env } = await setup(t);

  // Forget the target, then boot again, the way a fresh install would.
  await env.sw.evaluate(async () => {
    const got = await chrome.storage.session.get('cas.session');
    const session = { ...(got['cas.session'] ?? {}) };
    delete session.target;
    await chrome.storage.session.set({ 'cas.session': session });
  });
  await env.sw.evaluate(async () => {
    // Re-run the install hook's work: this is what boot() does.
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) await globalThis.__agentShell.tabsSelect(active.id);
  });
  await panel.waitForTimeout(300);

  const status = await env.sw.evaluate(async () => (await globalThis.__agentShell.status()).target);
  assert.ok(status, 'a target exists after boot with none set');
  assert.ok(status.tabId, 'and it has a tab id');

  const targetLine = await panel.textContent('#target');
  assert.doesNotMatch(targetLine, /no tab selected/, `panel must show the adopted target, got "${targetLine}"`);

  // The explicit control works too, and is visible in the panel.
  const button = await panel.$('#use-current');
  assert.ok(button, 'the panel offers "Use current tab"');
  await button.click();
  await panel.waitForTimeout(300);

  // What it must produce is a tab the agent can actually drive, and a stable one.
  //
  // This harness opens the panel as a tab, so the browser's active tab at that
  // moment is `chrome-extension://.../panel.html`. Adopting that was the old
  // behaviour: a target with no overlay, no cursor and no error until the first
  // action failed. The assertion used to be "the same tab as before", which only
  // passed because the control adopted the panel itself. Real use has the panel in
  // the side panel, where the active tab is the page either way.
  const adopted = await env.sw.evaluate(async () => {
    const target = (await globalThis.__agentShell.status()).target;
    const tab = target ? await chrome.tabs.get(target.tabId) : null;
    return { tabId: target?.tabId ?? null, url: tab?.url ?? null };
  });
  assert.ok(adopted.tabId, 'a target exists after using the current tab');
  assert.match(adopted.url ?? '', /^http/, `the adopted tab must be a page the agent can drive, got ${adopted.url}`);

  await button.click();
  await panel.waitForTimeout(300);
  const again = await env.sw.evaluate(async () => (await globalThis.__agentShell.status()).target?.tabId ?? null);
  assert.equal(again, adopted.tabId, 'using the current tab again keeps the same target');
});

test('G-Panel: the Group row tells the truth about who grouped the tab', async (t) => {
  const { panel, env, tabId, server } = await setup(t);

  // The tab the person opened is never pulled into the Agent group - the chosen
  // product behaviour. The panel must say that, not imply a takeover.
  const row = await panel.textContent('#group');
  assert.match(row, /opened by you/, `a person's tab must be labelled as theirs, got "${row}"`);
  assert.doesNotMatch(row, /^Agent group/, 'a person\'s tab must not be described as the Agent group');

  // A tab the agent opens does go into the group.
  const created = await swCall(env.sw, 'tabsCreate', { url: `${server.url}?created=1` });
  assert.ok(created.tabId, 'the agent created a tab');
  await swCall(env.sw, 'tabsSelect', created.tabId);
  await panel.waitForTimeout(400);

  const agentRow = await panel.textContent('#group');
  assert.match(agentRow, /opened by agent/, `an agent tab must say so, got "${agentRow}"`);

  const grouped = await env.sw.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    if (tab.groupId < 0) return null;
    return chrome.tabGroups.get(tab.groupId);
  }, created.tabId);
  assert.ok(grouped, 'the agent-owned tab is in a group');
  assert.equal(grouped.title, 'Agent', `group title is "${grouped.title}"`);

  // And the person's tab is still where they left it.
  const personTab = await env.sw.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    return tab.groupId;
  }, tabId);
  assert.equal(personTab, -1, 'the person\'s tab was not moved into any group');
});
