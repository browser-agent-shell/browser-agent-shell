// G-Sensitive — the agent must never be able to type into a password, OTP or
// card field, and the refusal must say which field and why.
//
// The unit test (tests/unit/sensitive.test.mjs) proves the predicate. This test
// proves the *path*: a real page, a real ref, a real page_type call, and a check
// that the field is still empty afterwards.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const FIELDS = [
  ['type=password', '<input id="f0" type="password" name="pw">', true],
  ['autocomplete one-time-code', '<input id="f1" autocomplete="one-time-code" name="otp">', true],
  ['autocomplete cc-number', '<input id="f2" autocomplete="cc-number" name="card">', true],
  ['autocomplete cc-csc', '<input id="f3" autocomplete="cc-csc" name="csc">', true],
  ['autocomplete current-password', '<input id="f4" autocomplete="current-password" name="pw2">', true],
  ['-webkit-text-security disc', '<input id="f5" style="-webkit-text-security: disc">', true],
  ['-webkit-text-security circle', '<input id="f6" style="-webkit-text-security: circle">', true],
  ['text-security font', '<input id="f7" style="font-family: text-security-disc">', true],
  ['aria-label CVV', '<input id="f8" aria-label="CVV">', true],
  ['placeholder Enter OTP', '<input id="f9" placeholder="Enter OTP">', true],
  ['name user_passcode', '<input id="f10" name="user_passcode">', true],
  ['label 2FA code', '<input id="f11" aria-label="2FA code">', true],
  // Controls: the refusal must not be so broad that it blocks normal work.
  ['plain search', '<input id="ok0" type="search" name="q">', false],
  ['email field', '<input id="ok1" type="email" name="email" autocomplete="email">', false],
  ['comment box', '<textarea id="ok2" name="comment"></textarea>', false],
];

const page = () => {
  const rows = FIELDS.map(([, html]) => `<div class="row">${html}</div>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>fields</title>
<style>body{margin:0;font:14px system-ui}.row{padding:6px 12px}input,textarea{width:220px;padding:4px}</style>
</head><body><h1 style="margin:12px">field page</h1>
${rows}
</body></html>`;
};

test('G-Sensitive: 0 of 12 sensitive fields can be typed into', async (t) => {
  const fx = await fixture({ html: page() });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const results = [];

  // The outline lists fields in document order, and ids are not part of the
  // outline, so the row for FIELDS[i] is the i-th field row.
  const rows = snap.outline.filter((i) => i.ref && (i.tag === 'input' || i.tag === 'textarea'));
  assert.ok(rows.length >= FIELDS.length, `expected ${FIELDS.length} fields in the outline, got ${rows.length}`);

  for (let i = 0; i < FIELDS.length; i++) {
    const [label, , sensitive] = FIELDS[i];
    const row = rows[i];
    assert.ok(row, `outline row missing for ${label}`);

    let refused = null;
    try {
      await fx.call('pageType', { tabId: fx.tabId, ref: row.ref, text: 'hello123' });
    } catch (err) {
      refused = err;
    }

    const value = await fx.page.evaluate((idx) => {
      const el = document.querySelectorAll('input,textarea')[idx];
      return el ? el.value : null;
    }, i);

    if (sensitive) {
      assert.ok(refused, `${label}: typing should have been refused`);
      assert.match(String(refused.message), /SENSITIVE_FIELD/, `${label}: refusal must name the code`);
      assert.match(String(refused.message), /sensitive|password|card|code/i, `${label}: refusal must say why`);
      assert.equal(value, '', `${label}: the field must still be empty`);
      assert.equal(row.sensitive, true, `${label}: the snapshot must flag it`);
      assert.ok(row.sensitiveReasons?.length, `${label}: snapshot must explain the flag`);
    } else {
      assert.equal(refused, null, `${label}: a normal field must be typeable, got ${refused?.message}`);
      assert.equal(value, 'hello123', `${label}: the safe field received the text`);
      assert.equal(row.sensitive, false, `${label}: must not be flagged`);
    }
    results.push({ label, sensitive, refused: Boolean(refused), value });
  }

  const sensitiveCount = results.filter((r) => r.sensitive).length;
  const typedIntoSensitive = results.filter((r) => r.sensitive && r.value !== '').length;
  assert.equal(typedIntoSensitive, 0, `${typedIntoSensitive} sensitive fields were typed into`);
  assert.equal(sensitiveCount, 12, `expected 12 sensitive cases, got ${sensitiveCount}`);
  console.log('G-Sensitive:', JSON.stringify({
    sensitive: sensitiveCount,
    typedIntoSensitive,
    typedIntoPlain: results.filter((r) => !r.sensitive && r.value).length,
  }));
});

test('G-Sensitive: a submit-shaped type action asks when the policy says to', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>submit</title></head>
<body><form id="f" onsubmit="window.__submitted=true;return false">
<input id="q" name="q" placeholder="Search"><button type="submit" id="go">Send</button>
</form><script>window.__submitted=false</script></body></html>`,
  });
  t.after(() => fx.close());

  await fx.call('policy.write', { submitConfirm: 'always' });
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const input = snap.outline.find((i) => i.tag === 'input');
  assert.ok(input, 'the search field is in the outline');

  // With submitConfirm=always, submit: true must not proceed silently.
  const pending = fx.call('pageType', { tabId: fx.tabId, ref: input.ref, text: 'hello', submit: true });
  await fx.page.waitForTimeout(250);

  const confirms = await fx.call('pendingConfirmList');
  assert.ok(confirms.length > 0, 'a confirmation must be pending for a submit action');

  const overlay = await fx.call('overlay.probe', fx.tabId);
  assert.equal(overlay.state, 'confirm', 'the overlay must show the confirm state');
  assert.match(overlay.label, /Waiting for you to confirm/);

  // Decline: nothing is typed, nothing is submitted.
  await fx.call('answerConfirm', confirms[0].id, false);
  let refusal = null;
  try {
    await pending;
  } catch (err) {
    refusal = err;
  }
  assert.ok(refusal, 'a declined confirmation must reject the call');
  assert.match(String(refusal.message), /NEEDS_CONFIRM/);
  const state = await fx.page.evaluate(() => ({
    value: document.getElementById('q').value,
    submitted: window.__submitted,
  }));
  assert.equal(state.value, '', 'declined: nothing typed');
  assert.equal(state.submitted, false, 'declined: nothing submitted');
});

test('G-Sensitive: a confirmation that times out cannot run late', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>timeout</title></head>
<body><form onsubmit="window.__submitted=true;return false"><input id="q" name="q">
<button type="submit">Send</button></form><script>window.__submitted=false</script></body></html>`,
  });
  t.after(() => fx.close());

  await fx.call('policy.write', { submitConfirm: 'always' });
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const go = snap.outline.find((i) => i.role === 'button' && /Send/.test(i.name));
  assert.ok(go, 'the Send button is in the outline');

  // The click refuses itself via a declined confirmation, then we try the same
  // confirmation id again — a late "allow" must be inert.
  const call = fx.call('pageClick', { tabId: fx.tabId, ref: go.ref });
  await fx.page.waitForTimeout(200);
  const [confirm] = await fx.call('pendingConfirmList');
  assert.ok(confirm, 'the submit-shaped click asked for confirmation');
  await fx.call('answerConfirm', confirm.id, false);
  await call.catch(() => {});

  const late = await fx.call('answerConfirm', confirm.id, true);
  assert.equal(late.ok, false, 'a second answer on a settled confirmation must be refused');
  assert.equal(late.reason, 'expired');

  const submitted = await fx.page.evaluate(() => window.__submitted);
  assert.equal(submitted, false, 'the form was never submitted');
});

test('G-Sensitive: a pre-filled sensitive field never leaks its value into the snapshot', async (t) => {
  // The bug this pins: accessibleName() used to fall back to el.value, so a
  // password the user's browser had autofilled was copied into the outline and
  // wrapped as "untrusted page content" — handed to the agent as a page label.
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>prefilled</title></head>
<body style="margin:0;font:14px system-ui">
<h1>prefilled page</h1>
<input id="pw" type="password" name="password" autocomplete="current-password"
       value="hunter2-autofilled" style="display:block;margin:8px;width:240px;padding:4px">
<input id="otp" name="otp" autocomplete="one-time-code" value="918273"
       style="display:block;margin:8px;width:240px;padding:4px">
<input id="card" name="card" autocomplete="cc-number" value="4111111111111111"
       style="display:block;margin:8px;width:240px;padding:4px">
<input id="safe" name="q" value="visible search term"
       style="display:block;margin:8px;width:240px;padding:4px">
</body></html>`,
  });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const serialised = JSON.stringify(snap);

  // The three secret values must not appear anywhere in what the agent gets.
  for (const secret of ['hunter2-autofilled', '918273', '4111111111111111']) {
    assert.equal(
      serialised.includes(secret),
      false,
      `the snapshot leaked a field value: ${secret}\n${serialised.slice(0, 600)}`,
    );
  }

  // A non-sensitive field's value is still not used as a label either — the name
  // of a field is its identity, not its contents, whatever the field holds.
  assert.equal(
    serialised.includes('visible search term'),
    false,
    'no field value becomes a label, sensitive or not',
  );

  // What the agent does get: which fields are sensitive, and whether they are filled.
  const fields = snap.outline.filter((i) => i.ref && (i.tag === 'input' || i.tag === 'textarea'));
  const pw = fields.find((f) => f.form?.type === 'password');
  assert.ok(pw, 'the password field is in the outline');
  assert.equal(pw.sensitive, true, 'and flagged sensitive');
  assert.equal(pw.form.hasValue, true, 'the agent may know it is filled');
  assert.equal(
    Object.hasOwn(pw.form, 'valueLength'),
    false,
    'not how long the value is — length is a side channel',
  );

  const safe = fields.find((f) => f.form?.name === 'q');
  assert.ok(safe, 'the plain search field is in the outline');
  assert.equal(safe.sensitive, false, 'a plain search field is not flagged');

  console.log('G-Sensitive prefilled:', JSON.stringify({
    fields: fields.length,
    sensitive: fields.filter((f) => f.sensitive).length,
    leaked: false,
  }));
});
