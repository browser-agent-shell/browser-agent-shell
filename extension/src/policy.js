// Session policy: what the agent may do without interrupting the person.
//
// Two separate questions, deliberately kept separate because they trade different
// things away:
//
//   originAutoAllow  An origin is granted for the session the moment the agent
//                    touches it, instead of asking in the panel. The grant is still
//                    recorded and still revocable under Sites; it just does not
//                    interrupt. This is purely friction: Chrome already holds
//                    <all_urls> for the debugger, so the per-origin prompt was the
//                    extension's own extra gate, not a Chrome permission.
//
//   submitConfirm    'never'   do not ask; run submit-shaped actions directly.
//                    'session' ask once per kind per session.
//                    'always'  ask every time.
//                    Default is 'never' at the owner's request. It is a real trade:
//                    a click that sends, pays or deletes runs without a prompt.
//                    The hard refusals are unaffected - sensitive fields, ungranted
//                    origins in strict mode, and tab ownership are never prompts.
//
// Stored in chrome.storage.session, so closing Chrome resets both. A policy that
// survives restarts is a policy the person forgets they set.

import { STORAGE } from './const.js';
import { push } from './log.js';

const KEY = 'cas.policy';

export const DEFAULTS = Object.freeze({
  originAutoAllow: true,
  submitConfirm: 'never',
});

/** tabId -> Set of confirm kinds already approved this session. */
const approved = new Map();

export async function read() {
  const got = await chrome.storage.session.get(KEY);
  return { ...DEFAULTS, ...(got[KEY] ?? {}) };
}

export async function write(patch) {
  const current = await read();
  const next = { ...current, ...patch };
  if (!['never', 'session', 'always'].includes(next.submitConfirm)) {
    throw new Error(`submitConfirm must be "never", "session" or "always", got "${next.submitConfirm}"`);
  }
  await chrome.storage.session.set({ [KEY]: next });
  await push({ step: 'policy', ...next });
  return next;
}

/** True when this submit kind should still ask on this tab. */
export async function needsConfirm(tabId, kind) {
  const policy = await read();
  if (policy.submitConfirm === 'never') return false;
  if (policy.submitConfirm === 'always') return true;
  const seen = approved.get(tabId);
  return !seen?.has(kind);
}

/** Record that the person approved this kind on this tab, so it stops asking. */
export function rememberApproval(tabId, kind) {
  const seen = approved.get(tabId) ?? new Set();
  seen.add(kind);
  approved.set(tabId, seen);
}

/** Forget approvals for a tab (navigation, or the target changed). */
export function forgetApprovals(tabId) {
  approved.delete(tabId);
}

export function snapshot() {
  return {
    approvals: [...approved.entries()].map(([tabId, kinds]) => ({ tabId, kinds: [...kinds] })),
  };
}

/** The storage key, exported so the panel and tests do not hard-code a string. */
export const POLICY_KEY = KEY;
void STORAGE;
