// Tab groups: one agent group per domain, swept when idle.
//
// Colour note: the phase 01 file and the measured evidence in plan.md §1 both
// say blue; README §7.2 says purple. The phase file is execution authority, so
// blue is the default. The value is a single constant if that decision changes.

import { ERR, ShellError, STORAGE } from './const.js';
import { push } from './log.js';

const AGENT_GROUP_COLOR = 'blue';
const AGENT_GROUP_TITLE = 'Agent';
const MAX_GROUPS = 8;

async function loadState() {
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  return got[STORAGE.SESSION] ?? {};
}

async function saveState(state) {
  const current = await loadState();
  await chrome.storage.session.set({ [STORAGE.SESSION]: { ...current, ...state } });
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
    if (!stillThere) {
      delete groups[groupId];
      groupId = undefined;
    }
  }

  const gid = await chrome.tabs.group({
    tabIds: [tabId],
    ...(groupId ? { groupId } : {}),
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
      .map((id) => ({ id, createdAt: groups[id].createdAt ?? 0 }))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, gids.length - MAX_GROUPS);
    for (const { id } of oldest) {
      const tabs = await chrome.tabs.query({ groupId: id }).catch(() => []);
      await chrome.tabs.ungroup(tabs.map((t) => t.id)).catch(() => {});
      delete groups[id];
    }
  }

  await saveState({ groups });
  await push({ step: 'tab-group', tabId, gid, domain, color });
  return { tabId, groupId: gid, domain, color, title: AGENT_GROUP_TITLE };
}

export async function ensureAgentGroup(domain, { color = AGENT_GROUP_COLOR, title } = {}) {
  const state = await loadState();
  const groups = state.groups ?? {};
  const found = Object.entries(groups).find(([, g]) => g.domain === domain);
  if (found) {
    const groupId = Number(found[0]);
    const live = await chrome.tabGroups.get(groupId).catch(() => null);
    if (live) return { groupId, domain, color: live.color, title: live.title, existing: true };
  }
  const [firstTab] = await chrome.tabs.query({});
  if (!firstTab) throw new ShellError(ERR.NO_TARGET, 'No tab to attach a group to.');
  return { ...(await groupForDomain(firstTab.id, { title, color })), placeholder: true };
}

/** Ungroup tabs of agent groups that have been idle too long. */
export async function sweepIdle({ maxIdleMinutes = 30 } = {}) {
  const state = await loadState();
  const groups = state.groups ?? {};
  const cutoff = Date.now() - maxIdleMinutes * 60_000;
  const swept = [];
  for (const [gid, group] of Object.entries(groups)) {
    if ((group.createdAt ?? 0) > cutoff) continue;
    const tabs = await chrome.tabs.query({ groupId: Number(gid) }).catch(() => []);
    const stillOwned = tabs.filter((t) => group.memberStates?.[String(t.id)]);
    if (stillOwned.length && group.createdAt > cutoff) continue;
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
