// Ref store, worker side. The ref → element map lives in the page's isolated
// world (see walker.js); this module keys it by documentId and turns a stale
// handle into a refusal instead of a guess.

import { ERR, ShellError } from './const.js';
import { push } from './log.js';
import { inspectSensitivity } from './sensitive.js';
import { invalidateRefs, resolveRef, snapshotPage } from './walker.js';

/** last snapshot per tab, for diagnostics and stale detection */
const lastSnapshot = new Map();

export async function currentDocumentId(tabId) {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    return frame?.documentId ?? '';
  } catch {
    return '';
  }
}

export async function inject(tabId, func, args, world = 'ISOLATED') {
  // The shared element model (name, role, composed-tree walk) the injected functions
  // use. It defines a global in the isolated world, so it is loaded only there.
  if (world === 'ISOLATED') {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['src/dom-common.js'] });
  }
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func,
    args,
    world,
  });
  if (!result) throw new ShellError(ERR.ATTACH_FAILED, 'script injection returned no result');
  if (result.error) throw new ShellError(ERR.ATTACH_FAILED, `script injection failed: ${result.error}`);
  return result.result;
}

/**
 * Walk the page and return the outline. Sensitive fields are marked here, from
 * the same predicate the type action uses.
 */
export async function snapshot(tabId, { budgetMs = 2500, maxNodes = 50000, maxDepth = 90 } = {}) {
  const documentId = await currentDocumentId(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  const origin = (() => {
    try {
      return new URL(tab.url).origin;
    } catch {
      return null;
    }
  })();

  const result = await inject(tabId, snapshotPage, [
    { budgetMs, maxNodes, maxDepth, documentId, origin: origin ?? '' },
  ]);

  const outline = result.outline.map((item) => {
    if (!item.form) return item;
    const verdict = inspectSensitivity(item.form);
    return { ...item, sensitive: verdict.sensitive, sensitiveReasons: verdict.reasons };
  });

  const snapshotId = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  lastSnapshot.set(tabId, { snapshotId, documentId, at: Date.now(), url: tab.url });
  await push({
    step: 'snapshot',
    tabId,
    snapshotId,
    elements: outline.length,
    diagnostics: result.diagnostics,
  });
  return {
    snapshotId,
    tabId,
    documentId,
    url: result.url,
    title: result.title,
    outline,
    diagnostics: result.diagnostics,
  };
}

/** Resolve one ref. Throws STALE_REF rather than clicking something else. */
export async function resolve(tabId, ref) {
  const known = lastSnapshot.get(tabId);
  const documentId = await currentDocumentId(tabId);
  if (!known) {
    throw new ShellError(ERR.STALE_REF, 'No snapshot for this tab yet.', { tabId, ref });
  }
  if (known.documentId !== documentId) {
    throw new ShellError(ERR.STALE_REF, 'The page navigated since the snapshot.', {
      tabId,
      ref,
      reason: 'document-changed',
    });
  }

  const resolved = await inject(tabId, resolveRef, [{ ref, documentId }]);
  if (!resolved || resolved.stale) {
    const reason = resolved?.reason ?? 'unknown';
    // Each reason sends the caller somewhere different, so each gets its own sentence.
    const detail =
      reason === 'no-such-ref'
        ? `Ref ${ref} is not in the current snapshot (${resolved?.known ?? 0} refs in it). ` +
          'Refs are issued per snapshot, so check the ref against the latest page_snapshot.'
        : reason === 'document-changed'
          ? `The page navigated since the snapshot that issued ${ref}; take a new snapshot.`
          : reason === 'detached'
            ? `The element behind ${ref} is no longer in the document; take a new snapshot.`
            : reason === 'collected'
              ? `The element behind ${ref} was released by the page; take a new snapshot.`
              : `Ref ${ref} could not be resolved (${reason}); take a new snapshot.`;
    throw new ShellError(ERR.STALE_REF, detail, { tabId, ref, reason });
  }
  return { ...resolved, documentId, snapshotId: known.snapshotId };
}

export async function invalidate(tabId) {
  lastSnapshot.delete(tabId);
  try {
    return await inject(tabId, invalidateRefs, []);
  } catch {
    return { cleared: 0 };
  }
}

/**
 * Record that this tab now has a live ref store for `documentId`, without doing a
 * walk. Needed by `find`: a ref it hands out must be resolvable by `page_click`,
 * and `resolve` refuses any tab it has never heard of.
 */
export function noteSnapshot(tabId, { documentId, url = null }) {
  lastSnapshot.set(tabId, {
    snapshotId: `find${Date.now().toString(36)}`,
    documentId,
    at: Date.now(),
    url,
    via: 'find',
  });
}

export function lastSnapshotFor(tabId) {
  return lastSnapshot.get(tabId) ?? null;
}

export function allSnapshots() {
  return Object.fromEntries(lastSnapshot);
}
