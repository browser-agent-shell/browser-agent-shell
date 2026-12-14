// Tab target, ownership and creation.
//
// A tab the agent opened is owned; a tab the user opened never is. Closing a tab
// is the one irreversible action in the tool surface, so it is refused unless the
// tab is owned - the check lives here, not in the caller.

import { ERR, ShellError } from './const.js';
import { readSession, updateSession } from './session-store.js';
import { push } from './log.js';
import { forgetApprovals } from './policy.js';
import { domainOf, groupForDomain } from './groups.js';

const session = readSession;

async function patch(update) {
  return updateSession(update);
}

export async function getTarget() {
  const state = await session();
  return state.target ?? null;
}

/** What the panel shows for a target tab, read from the tab as it is now. */
async function describeTarget(tab) {
  const state = await session();
  const group = tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title,
    windowId: tab.windowId,
    groupId: tab.groupId,
    groupTitle: group ? group.title || null : null,
    // A group the agent created, as opposed to one the person made.
    agentGroup: tab.groupId >= 0 && Boolean(state.groups?.[String(tab.groupId)]),
    owned: Boolean(state.owned?.[String(tab.id)]?.owned),
  };
}

/**
 * Re-read the target tab after it changed (moved between groups, navigated,
 * retitled, or its group was renamed). The target used to be a snapshot from the
 * moment it was chosen, so the panel kept showing a group the tab had left.
 */
export async function refreshTarget(tabId) {
  const current = (await session()).target;
  if (!current?.tabId || (tabId !== undefined && current.tabId !== tabId)) return null;
  const tab = await chrome.tabs.get(current.tabId).catch(() => null);
  if (!tab) return null;
  const target = { ...current, ...(await describeTarget(tab)) };
  await updateSession((state) => (state.target?.tabId === target.tabId ? { target } : {}));
  return target;
}

export async function setTarget(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  const target = { ...(await describeTarget(tab)), at: Date.now() };
  const previous = (await session()).target;
  await patch({ target });
  if (previous?.tabId && previous.tabId !== tabId) {
    // An approval given for one tab is not an approval for the next one.
    forgetApprovals(previous.tabId);
  }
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
  throw new ShellError(
    ERR.NO_TARGET,
    'No target tab. Pass tabId from tabs_list, or open one with tabs_create (which becomes the target).',
  );
}

/**
 * The MCP client whose job is running. The daemon tags every job with the client
 * that sent it; tabs that client opens are its own, and another client's call
 * cannot close or regroup them. Jobs run one at a time, so one slot is enough.
 */
let currentClient = null;
export async function runAsClient(clientId, fn) {
  const before = currentClient;
  currentClient = typeof clientId === 'string' && clientId ? clientId : null;
  try {
    return await fn();
  } finally {
    currentClient = before;
  }
}

export async function markOwned(tabId) {
  // Read and write inside one update, so a concurrent update cannot drop this tab.
  const next = await updateSession((state) => ({
    owned: {
      ...(state.owned ?? {}),
      [String(tabId)]: { owned: true, createdAt: Date.now(), ...(currentClient ? { clientId: currentClient } : {}) },
    },
  }));
  return next.owned[String(tabId)];
}

/** Owned by the agent, and by this client when both the tab and the call name one. */
export async function isOwned(tabId) {
  const state = await session();
  const entry = state.owned?.[String(tabId)];
  if (!entry?.owned) return false;
  return !entry.clientId || !currentClient || entry.clientId === currentClient;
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
export async function createTab({ url, group = true, active = false, newWindow = false } = {}) {
  if (!url) throw new ShellError(ERR.BAD_ARGS, 'tabs_create needs a url');
  // A window of its own is what resize_window needs: every tab in it is the agent's.
  const tab = newWindow
    ? (await chrome.windows.create({ url, focused: Boolean(active) })).tabs[0]
    : await chrome.tabs.create({ url, active });
  await markOwned(tab.id);
  let grouped = null;
  if (group && /^https?:|^file:/.test(url)) {
    grouped = await groupForDomain(tab.id).catch(() => null);
  }
  await push({ step: 'tab-created', tabId: tab.id, url, owned: true, groupId: grouped?.groupId ?? null });
  return { tabId: tab.id, windowId: tab.windowId, url, owned: true, groupId: grouped?.groupId ?? null, newWindow: Boolean(newWindow) };
}

/** Close a tab - owned tabs only, no exceptions. */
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
