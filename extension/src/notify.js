// Desktop notification when the panel is not open but the agent needs a decision.
//
// Rate-limited on purpose: a confirmation request that repeats every second is a
// notification the person turns off, and then the one that matters is missed too.

const MIN_GAP_MS = 30_000;
const last = new Map();

export function shouldNotify(id, now = Date.now()) {
  const previous = last.get(id) ?? 0;
  if (now - previous < MIN_GAP_MS) return false;
  last.set(id, now);
  return true;
}

export function reset(id) {
  last.delete(id);
}

/**
 * @returns {Promise<{shown: boolean, reason?: string}>}
 */
export async function notifyConfirm({ id = 'confirm', title, message }, chromeApi = chrome) {
  if (!shouldNotify(id)) return { shown: false, reason: 'rate-limited' };
  try {
    await chromeApi.notifications.create(`cas-${id}`, {
      type: 'basic',
      iconUrl: chromeApi.runtime.getURL('media/icon128.png'),
      title: title ?? 'browser-agent-shell needs your confirmation',
      message: message ?? 'Open the side panel to approve or cancel.',
      priority: 2,
    });
    return { shown: true };
  } catch (err) {
    // A missing icon or a denied permission must not break the confirmation
    // itself; the panel is still the source of truth.
    return { shown: false, reason: String(err?.message ?? err) };
  }
}

export function clear(id) {
  try {
    chrome.notifications.clear(`cas-${id}`);
  } catch {
    /* nothing to clear */
  }
}
