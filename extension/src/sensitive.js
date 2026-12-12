// Sensitive-field detection — pure, no DOM, so it can be unit-tested without a
// browser and used identically by the worker, the panel and the daemon.
//
// Rules 1–4 come from the Claude for Chrome bundle analysis
// (docs/claude-bundle-analysis.md §3.2). Rule 5 (name/placeholder heuristics) is
// this project's addition: many sites hide a card number behind a field that is
// plain type="text" with nothing but a label to go on.

const AUTOCOMPLETE_SENSITIVE = [
  'current-password',
  'new-password',
  'one-time-code',
  'cc-name',
  'cc-given-name',
  'cc-additional-name',
  'cc-family-name',
  'cc-number',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-csc',
  'cc-type',
];

// Word-boundary patterns. Deliberately not a substring match: "pin" must not
// fire on "spinner", and "cvv" must not fire on "cvvhelp" prose fields.
const LABEL_PATTERNS = [
  { re: /\bpassword\b|\bpasswd\b|\bpassphrase\b/i, reason: 'password-like label' },
  { re: /\bone[\s-]?time\b|\botp\b|\b2fa\b|\bmfa\b|\btotp\b/i, reason: 'one-time-code label' },
  { re: /\bcvv\b|\bcvc\b|\bcsc\b|\bsecurity code\b|\bcard verification\b/i, reason: 'card security code label' },
  { re: /\bcard number\b|\bcc-number\b|\bcredit card\b|\bdebit card\b/i, reason: 'card number label' },
  { re: /\bssn\b|\bsocial security\b/i, reason: 'government id label' },
  { re: /\bpin\b|\bpasscode\b/i, reason: 'pin label' },
  { re: /\bexpir(y|ation)\b/i, reason: 'card expiry label' },
];

/**
 * Field names glue words together in every convention a site might use:
 * `user_passcode`, `cardNumber`, `cc-csc`, `pinCode`. Matching the raw string
 * missed all of those because `_`/`-`/camelCase are not word boundaries.
 */
function words(value) {
  return String(value)
    // Only split after a lowercase letter: splitting after a digit turned "2FA"
    // into "2 FA", which then matched nothing.
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim();
}

/** @returns {{sensitive: boolean, reasons: string[]}} */
export function inspectSensitivity(facts = {}) {
  const reasons = [];
  const type = String(facts.type ?? '').toLowerCase();
  const autocomplete = String(facts.autocomplete ?? '').toLowerCase();
  const tokens = autocomplete.split(/\s+/).filter(Boolean);
  const textSecurity = String(facts.webkitTextSecurity ?? '').toLowerCase().trim();
  const fontFamily = String(facts.fontFamily ?? '').toLowerCase();

  if (type === 'password') reasons.push('password field');
  if (type === 'hidden') reasons.push('hidden input');

  for (const token of tokens) {
    if (AUTOCOMPLETE_SENSITIVE.includes(token) || token.startsWith('cc-')) {
      reasons.push(`autocomplete=${token}`);
      break;
    }
  }

  if (textSecurity && textSecurity !== 'none') {
    reasons.push(`-webkit-text-security: ${textSecurity}`);
  }

  if (fontFamily.includes('text-security')) {
    reasons.push(`text-security font: ${facts.fontFamily}`);
  }

  if (facts.inputMode && String(facts.inputMode).toLowerCase() === 'numeric' && type === 'password') {
    reasons.push('numeric password input');
  }

  const labels = [facts.ariaLabel, facts.placeholder, facts.name, facts.id, facts.label]
    .filter(Boolean)
    .map(String);
  for (const raw of labels) {
    const value = words(raw);
    for (const { re, reason } of LABEL_PATTERNS) {
      if (re.test(value)) {
        reasons.push(`${reason} ("${raw.slice(0, 40)}")`);
        break;
      }
    }
  }

  return { sensitive: reasons.length > 0, reasons: [...new Set(reasons)] };
}

export function isSensitive(facts) {
  return inspectSensitivity(facts).sensitive;
}

/** Convenience for a resolved element's form facts (see walker.resolveRef). */
export function assertTypeable(facts) {
  const verdict = inspectSensitivity(facts ?? {});
  if (verdict.sensitive) {
    return {
      ok: false,
      code: 'SENSITIVE_FIELD',
      message: `Refused: this field looks sensitive (${verdict.reasons.join('; ')}). Type it yourself.`,
      reasons: verdict.reasons,
    };
  }
  return { ok: true };
}
