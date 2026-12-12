// Tab target, ownership and creation.
//
// A tab the agent opened is owned; a tab the user opened never is. Closing a tab
// is the one irreversible action in the tool surface, so it is refused unless the
// tab is owned — the check lives here, not in the caller.

import { ERR, ShellError, STORAGE } from './const.js';
import { push } from './log.js';
import { domainOf, groupForDomain } from './groups.js';

async function session() {
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  return got[STORAGE.SESSION] ?? {};
}

async function patch(update) {
  const current = await session();
  const next = { ...current, ...update };
  await chrome.storage.session.set({ [STORAGE.SESSION]: next });
  return next;
}

export async function getTarget() {
  const state = await session();
  return state.target ?? null;
}

export async function setTarget(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  const owned = await isOwned(tabId);
  const target = {
    tabId,
    url: tab.url,
    title: tab.title,
    windowId: tab.windowId,
    groupId: tab.groupId,
    owned,
    at: Date.now(),
  };
  await patch({ target });
  await push({ step: 'target', tabId, url: tab.url, title: tab.title });
  return target;
}

/**
 * Forget the target, returning what it was.
 *
 * Stopping the agent has to stop the overlay too, and the overlay is gated on
 * "is this tab the target". Leaving the target set meant a stopped agent still had
 * a badge on someone's tab.
 */
export async function clearTarget() {
  const state = await session();
  const previous = state.target ?? null;
  await patch({ target: null });
  if (previous) await push({ step: 'target-cleared', tabId: previous.tabId });
  return previous;
}

export async function resolveTargetTab(explicit) {
  if (explicit) return explicit;
  const target = await getTarget();
  if (target?.tabId) {
    const alive = await chrome.tabs.get(target.tabId).catch(() => null);
    if (alive) return target.tabId;
  }
  throw new ShellError(ERR.NO_TARGET, 'No target tab. Pick one with tabs_select.');
}

export async function markOwned(tabId) {
  const state = await session();
  const owned = { ...(state.owned ?? {}), [String(tabId)]: { owned: true, createdAt: Date.now() } };
  await patch({ owned });
  return owned[String(tabId)];
}

export async function isOwned(tabId) {
  const state = await session();
  return Boolean(state.owned?.[String(tabId)]?.owned);
}

export async function listTabs() {
  const tabs = await chrome.tabs.query({});
  const state = await session();
  const groups = state.groups ?? {};
  return tabs.map((tab) => {
    const group = groups[String(tab.groupId)] ?? null;
    return {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      active: tab.active,
      windowId: tab.windowId,
      groupId: tab.groupId >= 0 ? tab.groupId : null,
      groupTitle: group?.title ?? null,
      domain: domainOf(tab.url ?? ''),
      owned: Boolean(state.owned?.[String(tab.id)]?.owned),
      isTarget: state.target?.tabId === tab.id,
    };
  });
}

/** Open a background tab that belongs to the task, and group it by domain. */
export async function createTab({ url, group = true, active = false } = {}) {
  if (!url) throw new ShellError(ERR.BAD_ARGS, 'tabs_create needs a url');
  const tab = await chrome.tabs.create({ url, active });
  await markOwned(tab.id);
  let grouped = null;
  if (group && /^https?:|^file:/.test(url)) {
    grouped = await groupForDomain(tab.id).catch(() => null);
  }
  await push({ step: 'tab-created', tabId: tab.id, url, owned: true, groupId: grouped?.groupId ?? null });
  return { tabId: tab.id, url, owned: true, groupId: grouped?.groupId ?? null };
}

/** Close a tab — owned tabs only, no exceptions. */
export async function closeTab(tabId) {
  if (!(await isOwned(tabId))) {
    await push({ step: 'close-refused', tabId });
    throw new ShellError(
      ERR.NOT_OWNED,
      'Refusing to close a tab the agent did not open. Ask the user to close it.',
      { tabId },
    );
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  await chrome.tabs.remove(tabId);
  const state = await session();
  const owned = { ...(state.owned ?? {}) };
  delete owned[String(tabId)];
  await patch({ owned });
  await push({ step: 'tab-closed', tabId });
  return { tabId, closed: true };
}
