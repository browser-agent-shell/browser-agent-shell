// G-Dialog - a page's confirm() must never silently answer "no".
//
// The premise this gate was written against was wrong, and the measurement is the
// interesting part (see extension/src/dialog.js for the full note):
//
//   * a dialog does NOT freeze the page while chrome.debugger is attached -
//     verified by clicking a second button immediately afterwards and watching the
//     page's counter go 0 → 1;
//   * Chrome dismisses the dialog itself ~13 ms later, and the page sees
//     `false` (or `null` for prompt);
//   * reacting synchronously in Page.javascriptDialogOpening wins that race.
//
// So the product claim is not "actions don't hang". It is: the agent can make a
// confirm say **yes** when the user approved it, and when it did not, the
// auto-dismissal is visible instead of looking like success.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>dialog page</title>
<style>html,body{margin:0;font:14px system-ui}
#c{position:absolute;left:160px;top:180px;width:200px;height:44px}
#a{position:absolute;left:160px;top:250px;width:200px;height:44px}
#p{position:absolute;left:160px;top:320px;width:200px;height:44px}
#free{position:absolute;left:160px;top:390px;width:200px;height:44px}
#out{position:absolute;left:160px;top:460px}
</style></head><body>
<h1 style="margin:12px">dialog page</h1>
<!-- Neutral labels: a button named "Confirm"/"Delete" is submit-shaped and would
     ask the user to confirm the *click* before any dialog opened, which is a
     different gate and would mask this one. -->
<button id="c">Ask to erase</button>
<button id="a">Notify</button>
<button id="p">Ask name</button>
<button id="free">Free</button>
<div id="out">no answer yet</div>
<script>
  window.__freeClicks = 0;
  const out = document.getElementById('out');
  document.getElementById('free').addEventListener('click', () => {
    window.__freeClicks++;
    out.textContent = 'free clicks: ' + window.__freeClicks;
  });
  document.getElementById('c').addEventListener('click', () => {
    const ok = window.confirm('Delete everything?');
    out.textContent = 'confirm returned: ' + ok;
  });
  document.getElementById('a').addEventListener('click', () => {
    window.alert('Just so you know');
    out.textContent = 'alert returned';
  });
  document.getElementById('p').addEventListener('click', () => {
    const value = window.prompt('Your name?', 'default');
    out.textContent = 'prompt returned: ' + String(value);
  });
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  // This file is about the confirmation path. The product default is now "never
  // ask" (extension/src/policy.js), so the path is switched on explicitly here
  // rather than assumed.
  await fx.call('policy.write', { submitConfirm: 'always' });
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = (label) => snap.outline.find((i) => i.role === 'button' && i.name === label);
  t.after(() => fx.close());
  return { fx, snap, button };
}

async function pageText(fx) {
  return fx.page.evaluate(() => document.getElementById('out').textContent);
}

test('G-Dialog: an unarmed confirm is auto-dismissed, and the agent can see that it was', async (t) => {
  const { fx, button } = await setup(t);

  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  await fx.page.waitForTimeout(400);

  // Chrome answered for us. The page took the "no" branch.
  assert.match(await pageText(fx), /confirm returned: false/, 'an unarmed confirm resolves to false');

  // The important part: this is not silent. Status reports the auto-dismissal, so
  // an agent that thought it had confirmed something can find out that it did not.
  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.open, false, 'the dialog is not still open');
  assert.ok(
    status.recentAutoDismissals >= 1,
    `status must report the auto-dismissal, got ${JSON.stringify(status)}`,
  );
  const recent = status.recent.at(-1);
  assert.equal(recent.kind, 'confirm');
  assert.equal(recent.answer, 'auto-dismissed');
  assert.match(recent.message, /Delete everything/, 'the page message is readable for diagnosis');

  const log = await fx.call('log');
  assert.ok(
    log.some((e) => e.step === 'dialog-auto-dismissed' && /Delete everything/.test(e.message ?? '')),
    'the auto-dismissal is in the extension log',
  );
});

test('G-Dialog: the page is not frozen - an action right after the dialog still lands', async (t) => {
  const { fx, button } = await setup(t);

  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  // Immediately, with no grace period.
  const started = Date.now();
  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Free').ref });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 3000, `the follow-up click took ${elapsed} ms - it should not be blocked`);
  assert.match(await pageText(fx), /free clicks: 1/, 'the follow-up click reached the page');

  // This is the measured fact that replaced the original premise: a dialog does
  // not block input while the debugger is attached.
  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.open, false);
  console.log('G-Dialog: follow-up click after a dialog took', elapsed, 'ms');
});

test('G-Dialog: arming accept makes the page see true, and asks the user first', async (t) => {
  const { fx, button } = await setup(t);

  // Arming accept is submit-shaped: the user is asked before anything happens.
  const armPromise = fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: true });
  await fx.page.waitForTimeout(250);
  const [pending] = await fx.call('pendingConfirmList');
  assert.ok(pending, 'arming accept must queue a confirmation for the user');
  assert.match(pending.summary, /accept/i);

  await fx.call('answerConfirm', pending.id, true);
  const armed = await armPromise;
  assert.equal(armed.armed.accept, true, 'the intent is armed');

  // Now the action that opens the dialog. The handler answers inside the 13 ms
  // window, so the page takes the "yes" branch.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  await fx.page.waitForTimeout(400);

  assert.match(
    await pageText(fx),
    /confirm returned: true/,
    'with intent armed, the page must see true - this is the capability the whole tool exists for',
  );

  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.armed, null, 'the intent is consumed, not left armed for a later dialog');
  assert.equal(status.recent.at(-1).answer, 'accepted');

  // And the next dialog goes back to the safe default: dismissed.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  await fx.page.waitForTimeout(400);
  assert.match(await pageText(fx), /confirm returned: false/, 'without arming, a confirm still defaults to false');
});

test('G-Dialog: declining the arm confirmation arms nothing', async (t) => {
  const { fx, button } = await setup(t);

  const armPromise = fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: true });
  await fx.page.waitForTimeout(250);
  const [pending] = await fx.call('pendingConfirmList');
  assert.ok(pending);
  await fx.call('answerConfirm', pending.id, false);

  let refused = null;
  try {
    await armPromise;
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'a declined arm must reject');
  assert.match(String(refused.message), /NEEDS_CONFIRM/);

  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.armed, null, 'nothing was armed');

  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  await fx.page.waitForTimeout(400);
  assert.match(await pageText(fx), /confirm returned: false/, 'the page still takes the safe branch');
});

test('G-Dialog: arm then disarm leaves nothing behind', async (t) => {
  const { fx, button } = await setup(t);

  // Dismiss-intent needs no user confirmation: it is the safe default anyway.
  await fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: false });
  let status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.armed.accept, false);

  await fx.call('pageDialog', { tabId: fx.tabId, action: 'disarm' });
  status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.armed, null, 'disarm clears the intent');

  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask to erase').ref });
  await fx.page.waitForTimeout(400);
  assert.match(await pageText(fx), /confirm returned: false/);
});

test('G-Dialog: alert and prompt are recognised by kind, and a prompt can be answered', async (t) => {
  const { fx, button } = await setup(t);

  // alert: nothing to answer, Chrome clears it; it must still be recorded by kind.
  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Notify').ref });
  await fx.page.waitForTimeout(400);
  let status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.recent.at(-1).kind, 'alert', `expected alert, got ${JSON.stringify(status.recent.at(-1))}`);
  assert.match(await pageText(fx), /alert returned/, 'the page continued past the alert');

  // prompt: armed with text, the page receives exactly that text. Arming accept is
  // submit-shaped, so it needs the user's confirmation first - the same rule as
  // everywhere else.
  const armPromise = fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: true, promptText: 'Ada' });
  await fx.page.waitForTimeout(200);
  const [pendingArm] = await fx.call('pendingConfirmList');
  assert.ok(pendingArm, 'arming accept for a prompt must ask the user too');
  await fx.call('answerConfirm', pendingArm.id, true);
  await armPromise;
  await fx.call('pageClick', { tabId: fx.tabId, ref: button('Ask name').ref });
  await fx.page.waitForTimeout(400);
  assert.match(
    await pageText(fx),
    /prompt returned: Ada/,
    'an armed prompt submits the text the agent supplied',
  );

  status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.recent.at(-1).kind, 'prompt');
  assert.equal(status.recent.at(-1).answer, 'accepted');
});

test('G-Dialog: status is safe when nothing has happened, and the actions are validated', async (t) => {
  const { fx } = await setup(t);

  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.open, false);
  assert.equal(status.armed, null);
  assert.deepEqual(status.recent, []);

  for (const action of ['accept', 'dismiss', 'nonsense']) {
    let refused = null;
    try {
      await fx.call('pageDialog', { tabId: fx.tabId, action });
    } catch (err) {
      refused = err;
    }
    assert.ok(refused, `action "${action}" must be refused`);
    assert.match(String(refused.message), /BAD_ARGS/);
  }

  let refusedArm = null;
  try {
    await fx.call('pageDialog', { tabId: fx.tabId, action: 'arm' });
  } catch (err) {
    refusedArm = err;
  }
  assert.ok(refusedArm, 'arm without accept must be refused');
  assert.match(String(refusedArm.message), /BAD_ARGS/);
});
