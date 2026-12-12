// Append-only action log, persisted in chrome.storage.local.
//
// The service worker can be suspended at any moment, so the log never lives
// only in memory: every push rewrites the stored array. Writes are chained so
// two concurrent actions cannot drop each other's entries.

import { STORAGE } from './const.js';

const MAX_ENTRIES = 500;
let cache = null;
let chain = Promise.resolve();

async function load() {
  if (cache) return cache;
  const got = await chrome.storage.local.get(STORAGE.LOG);
  cache = Array.isArray(got[STORAGE.LOG]) ? got[STORAGE.LOG] : [];
  return cache;
}

export function push(entry) {
  chain = chain
    .then(async () => {
      const log = await load();
      log.push({ at: new Date().toISOString(), ...entry });
      if (log.length > MAX_ENTRIES) log.splice(0, log.length - MAX_ENTRIES);
      await chrome.storage.local.set({ [STORAGE.LOG]: log });
    })
    .catch(() => {});
  return chain;
}

export async function read() {
  return [...(await load())];
}

export async function clear() {
  cache = [];
  await chrome.storage.local.set({ [STORAGE.LOG]: [] });
}
