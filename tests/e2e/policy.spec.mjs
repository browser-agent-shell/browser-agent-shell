// G-Policy - the "stop asking me" setting, and exactly what it does not turn off.
//
// Two separate annoyances, deliberately separate switches:
//   * per-site grant prompts → auto-allow for the session (still listed, still
//     revocable);
//   * submit-shaped confirms → ask once per session, then quiet.
//
// What it must NOT do: allow typing into a password field, or let the agent answer
// a page's confirm() on the person's behalf without ever having asked. Those are
// refusals and irreversible actions, not friction.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>policy</title>
<style>html,body{margin:0;font:14px system-ui}
button{position:absolute;left:120px;width:180px;height:40px}
#send{top:120px}#send2{top:180px}#plain{top:240px}
input{position:absolute;left:120px;top:310px;width:220px;padding:4px}
#out{position:absolute;left:120px;top:370px}
</style></head><body>
<button id="send">Send</button>
<button id="send2">Delete</button>
<button id="plain">Press</button>
<input id="pw" type="password" name="pw">
<div id="out">none</div>
<script>
  window.__sent = 0;
  document.getElementById('send').addEventListener('click', () => { window.__sent++; document.getElementById('out').textContent = 'sent1'; });
  document.getElementById('send2').addEventListener('click', () => { window.__sent++; document.getElementById('out').textContent = 'sent2'; });
  window.__plain = 0;
  document.getElementById('plain').addEventListener('click', () => { window.__plain++; });
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  t.after(() => fx.close());
  return { fx, snap, button: (name) => snap.outline.find((i) => i.role === 'button' && i.name === name) };
}

test('G-Policy: a new origin is auto-granted for the session, without a prompt', async (t) => {
  const { fx, snap } = await setup(t);

  const policyState = await fx.call('policy.read');
  assert.equal(policyState.originAutoAllow, true, 'auto-allow is the default');

  // Forget the origin, then act: no pending prompt should appear.
  await fx.call('forget', fx.origin);
  const pendingBefore = await fx.sw.evaluate(
    async () => (await chrome.storage.session.get('cas.pendingGrant'))['cas.pendingGrant'] ?? null,
  );
  assert.equal(pendingBefore, null);

  const button = snap.outline.find((i) => i.role === 'button' && i.name === 'Press');
  await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  assert.equal(await fx.page.evaluate(() => window.__plain), 1, 'the action ran');

  const grants = await fx.call('listGrants');
  assert.ok(grants[fx.origin], 'the origin was recorded as granted');
  assert.equal(grants[fx.origin].scope, 'session', 'and only for the session');

  const pendingAfter = await fx.sw.evaluate(
    async () => (await chrome.storage.session.get('cas.pendingGrant'))['cas.pendingGrant'] ?? null,
  );
  assert.equal(pendingAfter, null, 'no prompt was queued');

  const log = await fx.call('log');
  assert.ok(log.some((e) => e.step === 'grant-auto' && e.origin === fx.origin), 'the auto-grant is logged');
});

test('G-Policy: strict mode brings the per-site prompt back', async (t) => {
  const { fx, snap } = await setup(t);
  await fx.call('policy.write', { originAutoAllow: false });
  await fx.call('forget', fx.origin);

  const button = snap.outline.find((i) => i.role === 'button' && i.name === 'Press');
  let refused = null;
  try {
    await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'with auto-allow off, an ungranted origin is refused');
  assert.match(String(refused.message), /ORIGIN_NOT_GRANTED/);
  const pending = await fx.sw.evaluate(
    async () => (await chrome.storage.session.get('cas.pendingGrant'))['cas.pendingGrant'] ?? null,
  );
  assert.ok(pending, 'and a prompt is queued for the panel');
});

test('G-Policy: the default never asks, and submit-shaped actions run directly', async (t) => {
  const { fx, button } = await setup(t);
  // Default at the owner's request. Documented as a trade, not a safety claim.
  const defaults = await fx.call('policy.read');
  assert.equal(defaults.submitConfirm, 'never', 'the default is to not ask');

  const started = Date.now();
  const call = fx.call('pageClick', { tabId: fx.tabId, ref: button('Send').ref });
  await fx.page.waitForTimeout(200);
  const pendings = await fx.call('pendingConfirmList');
  assert.equal(pendings.length, 0, 'no prompt is queued');
  await call;
  assert.ok(Date.now() - started < 3000, 'and it did not wait for a timeout');
  assert.equal(await fx.page.evaluate(() => window.__sent), 1, 'the click landed');

  // The hard refusals are untouched: a password field is still refused.
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const pw = snap.outline.find((i) => i.tag === 'input' && i.form?.type === 'password');
  let refused = null;
  try {
    await fx.call('pageType', { tabId: fx.tabId, ref: pw.ref, text: 'x' });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'sensitive fields are refusals, not prompts');
});

test('G-Policy: session mode asks once per kind', async (t) => {
  const { fx, button } = await setup(t);
  await fx.call('policy.write', { submitConfirm: 'session' });

  // First submit-shaped click: asks.
  const first = fx.call('pageClick', { tabId: fx.tabId, ref: button('Send').ref });
  await fx.page.waitForTimeout(250);
  const [pending] = await fx.call('pendingConfirmList');
  assert.ok(pending, 'the first submit asks');
  await fx.call('answerConfirm', pending.id, true);
  await first;
  assert.equal(await fx.page.evaluate(() => window.__sent), 1);

  // Second submit-shaped click of the same kind: no prompt, runs immediately.
  const started = Date.now();
  const second = fx.call('pageClick', { tabId: fx.tabId, ref: button('Delete').ref });
  await fx.page.waitForTimeout(250);
  const pendings = await fx.call('pendingConfirmList');
  assert.equal(pendings.length, 0, 'the second submit does not ask again');
  await second;
  assert.ok(Date.now() - started < 3000, 'and it did not wait for a timeout');
  assert.equal(await fx.page.evaluate(() => window.__sent), 2, 'both clicks landed');

  const log = await fx.call('log');
  assert.ok(log.some((e) => e.step === 'confirm-skipped'), 'the skip is recorded, not silent');
});

test('G-Policy: "always" keeps asking every time', async (t) => {
  const { fx, button } = await setup(t);
  await fx.call('policy.write', { submitConfirm: 'always' });

  for (const name of ['Send', 'Delete']) {
    const call = fx.call('pageClick', { tabId: fx.tabId, ref: button(name).ref });
    await fx.page.waitForTimeout(220);
    const [pending] = await fx.call('pendingConfirmList');
    assert.ok(pending, `"${name}" must ask when submitConfirm is always`);
    await fx.call('answerConfirm', pending.id, true);
    await call;
  }
  assert.equal(await fx.page.evaluate(() => window.__sent), 2);
});

test('G-Policy: the setting never relaxes a sensitive field refusal', async (t) => {
  const { fx, snap } = await setup(t);
  // Whatever the person sets, these are refusals, not prompts.
  await fx.call('policy.write', { submitConfirm: 'session', originAutoAllow: true });

  const pw = snap.outline.find((i) => i.tag === 'input' && i.form?.type === 'password');
  assert.ok(pw, 'the password field is in the outline');
  let refused = null;
  try {
    await fx.call('pageType', { tabId: fx.tabId, ref: pw.ref, text: 'hunter2' });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'typing into a password is still refused');
  assert.match(String(refused.message), /SENSITIVE_FIELD/);
  assert.equal(await fx.page.evaluate(() => document.getElementById('pw').value), '');
});

test('G-Policy: the policy resets when Chrome restarts, and is visible in the panel', async (t) => {
  const { fx } = await setup(t);
  // chrome.storage.session is cleared by Chrome on restart by definition; what this
  // asserts is that the policy lives there and not in a permanent store.
  const where = await fx.sw.evaluate(async () => {
    const sessionHas = await chrome.storage.session.get('cas.policy');
    const localHas = await chrome.storage.local.get('cas.policy');
    return { session: Boolean(sessionHas['cas.policy']), local: Boolean(localHas['cas.policy']) };
  });
  await fx.call('policy.write', { submitConfirm: 'always' });
  const after = await fx.sw.evaluate(async () => {
    const sessionHas = await chrome.storage.session.get('cas.policy');
    const localHas = await chrome.storage.local.get('cas.policy');
    return { session: Boolean(sessionHas['cas.policy']), local: Boolean(localHas['cas.policy']) };
  });
  void where;
  assert.equal(after.session, true, 'the policy is in session storage');
  assert.equal(after.local, false, 'and never in permanent storage');

  // Invalid values are refused rather than silently stored.
  let refused = null;
  try {
    await fx.call('policy.write', { submitConfirm: 'sometimes' });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'unknown modes are refused');
});
