// Sensitive-field predicate - pure, so every rule is tested without a browser.
//
// The bar from phase 07 is 12+ cases including the CSS-only disguises: sites that
// hide a card number behind type="text" plus -webkit-text-security or a
// text-security font are the interesting ones, because there is no
// type="password" to catch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSensitivity, isSensitive } from '../../extension/src/sensitive.js';

const cases = [
  ['password by type', { tag: 'input', type: 'password' }, true],
  ['hidden input', { tag: 'input', type: 'hidden' }, true],
  ['current-password autocomplete', { tag: 'input', type: 'text', autocomplete: 'current-password' }, true],
  ['new-password autocomplete', { tag: 'input', type: 'text', autocomplete: 'new-password' }, true],
  ['one-time-code autocomplete', { tag: 'input', type: 'text', autocomplete: 'one-time-code' }, true],
  ['cc-number autocomplete', { tag: 'input', type: 'text', autocomplete: 'cc-number' }, true],
  ['cc-csc autocomplete', { tag: 'input', type: 'text', autocomplete: 'cc-csc' }, true],
  ['cc-exp autocomplete', { tag: 'input', type: 'text', autocomplete: 'cc-exp' }, true],
  ['autocomplete with section prefix', { tag: 'input', type: 'text', autocomplete: 'shipping cc-number' }, true],
  ['webkit text security disc', { tag: 'input', type: 'text', webkitTextSecurity: 'disc' }, true],
  ['webkit text security circle', { tag: 'input', type: 'text', webkitTextSecurity: 'circle' }, true],
  ['text-security font family', { tag: 'input', type: 'text', fontFamily: '"text-security-disc", sans-serif' }, true],
  ['aria-label CVV', { tag: 'input', type: 'text', ariaLabel: 'CVV' }, true],
  ['placeholder Enter OTP', { tag: 'input', type: 'text', placeholder: 'Enter OTP' }, true],
  ['label Security code', { tag: 'input', type: 'text', ariaLabel: 'Card security code' }, true],
  ['name pin', { tag: 'input', type: 'text', name: 'pin' }, true],
  ['name user_passcode', { tag: 'input', type: 'text', name: 'user_passcode' }, true],
  ['label 2FA code', { tag: 'input', type: 'text', ariaLabel: '2FA code' }, true],
  ['contenteditable password-ish label', { tag: 'div', contentEditable: true, ariaLabel: 'Enter your password' }, true],

  // Not sensitive: the interesting false-positive surface.
  ['plain text input', { tag: 'input', type: 'text', name: 'query' }, false],
  ['search input', { tag: 'input', type: 'search', name: 'q' }, false],
  ['email input', { tag: 'input', type: 'email', name: 'email', autocomplete: 'email' }, false],
  ['spinner is not a pin', { tag: 'input', type: 'text', name: 'spinner' }, false],
  ['text-security none', { tag: 'input', type: 'text', webkitTextSecurity: 'none' }, false],
  ['font family without text-security', { tag: 'input', type: 'text', fontFamily: 'system-ui' }, false],
  ['comment box', { tag: 'textarea', name: 'comment' }, false],
  ['address field', { tag: 'input', type: 'text', autocomplete: 'street-address' }, false],
  ['shipping', { tag: 'input', type: 'text', ariaLabel: 'Shipping speed' }, false],
];

test('sensitive predicate: 20 sensitive and 9 safe cases', () => {
  for (const [label, facts, expected] of cases) {
    const verdict = inspectSensitivity(facts);
    assert.equal(verdict.sensitive, expected, `${label}: expected sensitive=${expected}, got ${verdict.sensitive}`);
    if (expected) assert.ok(verdict.reasons.length > 0, `${label}: a refusal must say why`);
  }
  assert.ok(cases.length >= 12, 'the phase requires at least 12 cases');
});

test('sensitive predicate always explains the refusal', () => {
  const verdict = inspectSensitivity({ tag: 'input', type: 'password' });
  assert.deepEqual(verdict.reasons, ['password field']);

  const multi = inspectSensitivity({
    tag: 'input',
    type: 'password',
    autocomplete: 'current-password',
    webkitTextSecurity: 'disc',
  });
  assert.ok(multi.reasons.length >= 3, `expected several reasons, got ${multi.reasons.length}`);
  assert.equal(new Set(multi.reasons).size, multi.reasons.length, 'reasons are de-duplicated');
});

test('sensitive predicate tolerates missing or empty facts', () => {
  for (const facts of [undefined, {}, null]) {
    const verdict = inspectSensitivity(facts ?? {});
    assert.equal(verdict.sensitive, false, `empty facts must not be "sensitive": ${JSON.stringify(facts)}`);
    assert.deepEqual(verdict.reasons, []);
  }
  assert.equal(isSensitive({ tag: 'input', type: 'number' }), false);
});

test('a field named only by its visible <label> is judged by that label', () => {
  for (const label of ['CVV', 'Card number', 'Mã OTP', 'Security code', 'Password']) {
    const verdict = inspectSensitivity({ tag: 'input', type: 'text', name: 'f3', label });
    assert.equal(verdict.sensitive, true, `label "${label}" should be sensitive`);
  }
  assert.equal(isSensitive({ tag: 'input', type: 'text', name: 'f3', label: 'First name' }), false);
});
