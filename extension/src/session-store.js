// One writer for the session state in chrome.storage.session.
//
// Lease, tabs, groups, the debugger and the plan all keep their part of the session
// under one key, and each did its own read-modify-write. Two of those running
// together (an await apart) lost one update: measured, setPaused(true) and
// markOwned(7) started together and only one survived. Every update now goes through
// one promise chain, so each read sees the previous write.

import { STORAGE } from './const.js';

let chain = Promise.resolve();

export async function readSession() {
  // Wait for writes already queued, so a read right after an update sees it.
  await chain.catch(() => {});
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  return got[STORAGE.SESSION] ?? {};
}

/**
 * Apply `update` to the session state: an object to merge, or a function from the
 * current state to the fields to merge. Returns the new state.
 */
export function updateSession(update) {
  const run = chain.catch(() => {}).then(async () => {
    const got = await chrome.storage.session.get(STORAGE.SESSION);
    const current = got[STORAGE.SESSION] ?? {};
    const fields = typeof update === 'function' ? await update(current) : update;
    const next = { ...current, ...(fields ?? {}) };
    await chrome.storage.session.set({ [STORAGE.SESSION]: next });
    return next;
  });
  chain = run;
  return run;
}
