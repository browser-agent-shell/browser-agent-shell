// chrome.debugger lifecycle: attach, verify, re-attach after service worker
// suspension, detach.
//
// MV3 terminates the service worker after ~30 s idle and the debugger
// attachment does not survive that. So the map below is a cache, never the
// source of truth: `chrome.debugger.getTargets()` is. Every reconciliation path
// asks Chrome first.

import { ERR, ShellError, STORAGE } from './const.js';
import { push } from './log.js';

/** tabId -> { at, version, adopted } */
const attached = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BACKOFF = [250, 500, 1000];

function classify(err) {
  const msg = String(err?.message ?? err);
  if (/another debugger is already attached/i.test(msg)) return ERR.DEVTOOLS_CONFLICT;
  if (/no tab with (given )?id/i.test(msg)) return ERR.TAB_GONE;
  return ERR.ATTACH_FAILED;
}

function toShellError(code, tabId, err) {
  const detail = String(err?.message ?? err);
  if (code === ERR.DEVTOOLS_CONFLICT) {
    return new ShellError(
      code,
      'Another debugger is already attached to this tab. Close DevTools for it and try again.',
      { tabId },
    );
  }
  if (code === ERR.TAB_GONE) {
    return new ShellError(code, 'The tab no longer exists.', { tabId });
  }
  return new ShellError(code, `Could not attach the debugger: ${detail}`, { tabId });
}

async function persistSession(state) {
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  await chrome.storage.session.set({
    [STORAGE.SESSION]: { ...(got[STORAGE.SESSION] ?? {}), ...state },
  });
}

/**
 * Can this extension actually drive the tab right now?
 * Needed because chrome.debugger.getTargets().attached is true for ANY
 * attachment — DevTools, another CDP client, or us — so it cannot tell us whose
 * it is. A command that succeeds proves it is ours.
 */
async function probeOwnership(tabId) {
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: '1',
      returnByValue: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** Attach the debugger to a tab. Never retries a DevTools conflict. */
export async function attach(tabId, { retries = 3 } = {}) {
  if (attached.has(tabId)) return { tabId, attached: true, reused: true };

  let attempt = 0;
  for (;;) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      attached.set(tabId, { at: Date.now(), version: '1.3' });
      await push({ step: 'debugger-attached', tabId, attempt });
      await persistSession({
        debugger: { tabId, at: Date.now() },
        attachedTabs: [...attached.keys()],
      });
      return { tabId, attached: true };
    } catch (err) {
      const code = classify(err);
      if (code === ERR.DEVTOOLS_CONFLICT) {
        // "Another debugger is already attached" — but after a worker restart the
        // other debugger may be our own earlier attachment. Only a working
        // command distinguishes the two.
        if (await probeOwnership(tabId)) {
          attached.set(tabId, { at: Date.now(), version: '1.3', adopted: true });
          await push({ step: 'debugger-adopted', tabId });
          return { tabId, attached: true, adopted: true };
        }
        attached.delete(tabId);
        await push({ step: 'debugger-error', tabId, code, message: String(err?.message ?? err) });
        throw toShellError(code, tabId, err);
      }
      if (code === ERR.TAB_GONE) {
        attached.delete(tabId);
        await push({ step: 'debugger-error', tabId, code, message: String(err?.message ?? err) });
        throw toShellError(code, tabId, err);
      }
      if (attempt >= retries) {
        await push({ step: 'debugger-error', tabId, code, attempts: attempt + 1 });
        throw toShellError(code, tabId, err);
      }
      await sleep(BACKOFF[Math.min(attempt, BACKOFF.length - 1)]);
      attempt += 1;
    }
  }
}

/**
 * Attach if needed; cheap when already attached.
 *
 * The map is trusted here on purpose: getTargets() would report an attachment
 * that belongs to DevTools or to a CDP client, which is exactly how a false
 * "already attached" used to slip through. A genuinely lost attachment is
 * caught by sendCommand's retry, or by the reconcile alarm.
 */
export async function ensureAttached(tabId) {
  if (attached.has(tabId)) return { tabId, attached: true, reused: true };
  return attach(tabId);
}

export async function detach(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    /* already gone is fine */
  }
  attached.delete(tabId);
  await push({ step: 'debugger-detached', tabId });
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  const session = { ...(got[STORAGE.SESSION] ?? {}), attachedTabs: [...attached.keys()] };
  if (session.debugger?.tabId === tabId) delete session.debugger;
  await chrome.storage.session.set({ [STORAGE.SESSION]: session });
}

export function isAttached(tabId) {
  return attached.has(tabId);
}

/** Tabs we are holding a debugger attachment on, right now. */
export function attachedTabIds() {
  return [...attached.keys()];
}

/**
 * Let go of every tab except `keepTabId`.
 *
 * Chrome shows a persistent "an extension started debugging this browser" infobar
 * for as long as any attachment exists. Leaving one attached to a tab the agent is
 * no longer driving keeps that bar on screen over a tab the person is using — which
 * is exactly how it was reported: a plain YouTube tab, no agent target, banner
 * still up. Attaching must be a consequence of acting, so the attachment goes when
 * the acting stops.
 */
export async function detachAllExcept(keepTabId) {
  const dropped = [];
  for (const tabId of [...attached.keys()]) {
    if (tabId === keepTabId) continue;
    await detach(tabId);
    dropped.push(tabId);
  }
  return dropped;
}

/** Send a CDP command to a tab, ensuring the attachment first. */
export async function sendCommand(tabId, method, params = {}) {
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (err) {
    const code = classify(err);
    if (code === ERR.TAB_GONE) {
      attached.delete(tabId);
      throw toShellError(code, tabId, err);
    }
    if (/not attached/i.test(String(err?.message ?? err))) {
      attached.delete(tabId);
      await ensureAttached(tabId);
      return chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw err;
  }
}

/** True when the debugger is genuinely attached, per Chrome. */
export async function verifyAttached(tabId) {
  const targets = await chrome.debugger.getTargets().catch(() => []);
  return Boolean(targets.find((t) => t.tabId === tabId && t.attached));
}

/** Called by the 30 s alarm: re-attach the target tab if it slipped. */
export async function reconcile(tabId) {
  if (!tabId) return { skipped: true };
  const alive = await chrome.tabs.get(tabId).catch(() => null);
  if (!alive) {
    attached.delete(tabId);
    return { tabId, gone: true };
  }
  if (await verifyAttached(tabId)) return { tabId, attached: true };
  try {
    const res = await attach(tabId);
    await push({ step: 'debugger-reattached', tabId });
    return res;
  } catch (err) {
    await push({ step: 'debugger-reattach-failed', tabId, code: err.code ?? 'ATTACH_FAILED' });
    return { tabId, attached: false, code: err.code };
  }
}

/** Drop state for tabs that no longer exist. */
export async function sweepGoneTabs() {
  const tabs = await chrome.tabs.query({});
  const alive = new Set(tabs.map((t) => t.id));
  for (const tabId of [...attached.keys()]) {
    if (!alive.has(tabId)) attached.delete(tabId);
  }
  return [...attached.keys()];
}
