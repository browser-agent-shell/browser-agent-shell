// Origin grants.
//
// Honest scope note (docs/security-model.md has the long version): this
// extension declares host_permissions: ["<all_urls>"] because chrome.debugger and
// chrome.scripting need it to touch any tab at all. Chrome therefore reports
// every origin as already granted, and chrome.permissions.request({origins}) is a
// no-op - verified, not assumed. The grant recorded here is an additional gate the
// extension enforces itself, on top of the Chrome permission. Revoking it blocks
// the agent immediately; it does not and cannot reduce the Chrome permission
// without breaking the extension.

import { ERR, ShellError, STORAGE } from './const.js';
import { push } from './log.js';
// Static import: a dynamic `import()` is disallowed inside a service worker, and
// the failure was a TypeError at the moment of the first ungranted origin - which
// looked like "the origin gate is broken" rather than "this module cannot load".
import { read as readPolicy } from './policy.js';

const DEFAULT_SCOPE = 'session';

async function loadGrants() {
  const got = await chrome.storage.session.get(STORAGE.GRANTS);
  return got[STORAGE.GRANTS] ?? {};
}

async function saveGrants(grants) {
  await chrome.storage.session.set({ [STORAGE.GRANTS]: grants });
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export async function grant(origin, { scope = DEFAULT_SCOPE } = {}) {
  if (!origin || !/^https?:\/\//.test(origin)) {
    throw new ShellError(ERR.BAD_ARGS, `not an http(s) origin: ${origin}`);
  }
  const grants = await loadGrants();
  grants[origin] = { scope, at: Date.now() };
  await saveGrants(grants);
  await clearPending(origin);
  await push({ step: 'grant', origin, scope });
  return { origin, scope };
}

export async function forget(origin) {
  const grants = await loadGrants();
  delete grants[origin];
  await saveGrants(grants);
  // Chrome-side permission is global (<all_urls>); removing it here would disable
  // the extension itself, so it is only removed if it is not required.
  const required = chrome.runtime.getManifest().host_permissions ?? [];
  let chromeRemoved = false;
  if (!required.includes('<all_urls>') && !required.includes(origin)) {
    chromeRemoved = await chrome.permissions.remove({ origins: [`${origin}/*`] }).catch(() => false);
  }
  await push({ step: 'grant-forgotten', origin, chromeRemoved });
  return { origin, removed: true, chromeRemoved };
}

export async function listGrants() {
  return loadGrants();
}

export async function hasGrant(origin) {
  if (!origin) return false;
  const grants = await loadGrants();
  return Boolean(grants[origin]);
}

/** Remember which origin is waiting for a decision so the panel can ask. */
async function notePending(origin) {
  await chrome.storage.session.set({ 'cas.pendingGrant': { origin, at: Date.now() } });
  chrome.runtime.sendMessage({ type: 'grant-pending', origin }).catch(() => {});
}

async function clearPending(origin) {
  const got = await chrome.storage.session.get('cas.pendingGrant');
  if (!got['cas.pendingGrant'] || got['cas.pendingGrant'].origin === origin) {
    await chrome.storage.session.remove('cas.pendingGrant');
  }
}

/** Throws unless the origin has been granted; the message names the origin. */
export async function requireGrant(origin) {
  if (!origin) return { ok: true, origin: null };
  if (await hasGrant(origin)) return { ok: true, origin };

  // Session policy: grant on first touch instead of interrupting. Still recorded,
  // still listed under Sites, still revocable - only the prompt is skipped.
  const { originAutoAllow } = await readPolicy();
  if (originAutoAllow) {
    await grant(origin, { scope: 'session' });
    await push({ step: 'grant-auto', origin, scope: 'session' });
    return { ok: true, origin, auto: true };
  }

  await notePending(origin);
  throw new ShellError(
    ERR.NO_GRANT,
    `The user has not granted access to ${origin}. Ask them to allow it in the side panel.`,
    { origin },
  );
}
