// Tab groups: one agent group per domain, swept when idle.
//
// Colour note: the phase 01 file and the measured evidence in plan.md §1 both
// say blue; README §7.2 says purple. The phase file is execution authority, so
// blue is the default. The value is a single constant if that decision changes.

import { ERR, ShellError, STORAGE } from './const.js';
import { readSession, updateSession } from './session-store.js';
import { push } from './log.js';

const AGENT_GROUP_COLOR = 'blue';
const AGENT_GROUP_TITLE = 'Agent';
const MAX_GROUPS = 8;

const loadState = readSession;

async function saveState(state) {
  await updateSession(state);
}

/**
 * Record what a group is called, so `tabs_list` and the panel can see it.
 *
 * Called after a rename as well as after creation. Chrome is the place the name is
 * displayed; this is the place it is remembered. Keeping only the first meant a
 * rename through `group_update` left our record saying "Agent" forever, and the panel
 * showed a name that no longer matched the tab strip.
 */
export async function recordGroupMeta(groupId, { title, color } = {}) {
  if (!Number.isFinite(groupId) || groupId < 0) return null;
  const state = await loadState();
  const groups = { ...(state.groups ?? {}) };
  const previous = groups[String(groupId)];
  if (!previous) return null;
  groups[String(groupId)] = {
    ...previous,
    ...(title === undefined ? {} : { title }),
    ...(color === undefined ? {} : { color }),
  };
  await saveState({ groups });
  return groups[String(groupId)];
}

export function domainOf(url) {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** Put a tab in the agent group, creating or reusing the group for its domain. */
export async function groupForDomain(tabId, { title, color = AGENT_GROUP_COLOR } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  const domain = domainOf(tab.url) ?? 'unknown';

  const state = await loadState();
  const groups = state.groups ?? {};
  const existing = Object.entries(groups).find(([, g]) => g.domain === domain);

  let groupId;
  if (existing) {
    groupId = Number(existing[0]);
    const stillThere = await chrome.tabGroups.get(groupId).catch(() => null);
    // A group in another window is not reused: joining it would move the tab out of
    // the window it was opened in (a new window for resize_window, or the person's).
    if (!stillThere || stillThere.windowId !== tab.windowId) {
      if (!stillThere) delete groups[groupId];
      groupId = undefined;
    }
  }

  // A new group is made in the tab's own window. Without createProperties Chrome
  // makes it in the focused window and moves the tab there (measured: a tab opened
  // in a new window ended up back in the person's window, and the new one closed).
  const gid = await chrome.tabs.group({
    tabIds: [tabId],
    ...(groupId ? { groupId } : { createProperties: { windowId: tab.windowId } }),
  });

  const previous = groups[gid] ?? { mainTabId: tabId, domain, createdAt: Date.now(), memberStates: {} };
  const members = new Set(previous.memberStates ? Object.keys(previous.memberStates) : []);
  members.add(String(tabId));

  // Settle the title before storing it, and store what Chrome was told.
  //
  // The name was passed to chrome.tabGroups.update and never written to our own
  // record, so `tabs_list` reported `groupTitle: null` for a group Chrome had
  // correctly titled "Agent". The panel reads that field, and the agent uses it to
  // know which group is its own: a group with no name in the data is a group the
  // agent cannot reason about, however it looks in the tab strip.
  const settledTitle = title ?? previous.title ?? AGENT_GROUP_TITLE;

  groups[gid] = {
    ...previous,
    mainTabId: previous.mainTabId ?? tabId,
    domain,
    chromeGroupId: gid,
    title: settledTitle,
    color,
    memberStates: Object.fromEntries([...members].map((id) => [id, { joinedAt: Date.now() }])),
  };

  await chrome.tabGroups.update(gid, {
    color,
    title: settledTitle,
    collapsed: false,
  });

  // Cap the number of agent groups; close the oldest before making more.
  const gids = Object.keys(groups).map(Number);
  if (gids.length > MAX_GROUPS) {
    const oldest = gids
      .map((id) => ({ id, usedAt: groups[id].lastActiveAt ?? groups[id].createdAt ?? 0 }))
      .sort((a, b) => a.usedAt - b.usedAt)
      .slice(0, gids.length - MAX_GROUPS);
    for (const { id } of oldest) {
      const tabs = await chrome.tabs.query({ groupId: id }).catch(() => []);
      await chrome.tabs.ungroup(tabs.map((t) => t.id)).catch(() => {});
      delete groups[id];
    }
  }

  await saveState({ groups });
  await push({ step: 'tab-group', tabId, gid, domain, color });
  return { tabId, groupId: gid, domain, color, title: settledTitle };
}

/**
 * Note that the agent acted in this tab's group. Idle groups are swept by when they
 * were last used, not by when they were made: a group in use for an hour was being
 * ungrouped under the agent after 30 minutes.
 */
export async function touchTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.groupId < 0) return;
  await updateSession((state) => {
    const group = state.groups?.[String(tab.groupId)];
    if (!group) return {};
    return { groups: { ...state.groups, [String(tab.groupId)]: { ...group, lastActiveAt: Date.now() } } };
  });
}

/** Ungroup tabs of agent groups that have been idle too long. */
export async function sweepIdle({ maxIdleMinutes = 30 } = {}) {
  const state = await loadState();
  const groups = state.groups ?? {};
  const cutoff = Date.now() - maxIdleMinutes * 60_000;
  const swept = [];
  for (const [gid, group] of Object.entries(groups)) {
    if ((group.lastActiveAt ?? group.createdAt ?? 0) > cutoff) continue;
    const tabs = await chrome.tabs.query({ groupId: Number(gid) }).catch(() => []);
    if (tabs.length) await chrome.tabs.ungroup(tabs.map((t) => t.id)).catch(() => {});
    delete groups[gid];
    swept.push(Number(gid));
  }
  if (swept.length) {
    await saveState({ groups });
    await push({ step: 'groups-swept', swept });
  }
  return { swept };
}

export async function listGroups() {
  const state = await loadState();
  return state.groups ?? {};
}
