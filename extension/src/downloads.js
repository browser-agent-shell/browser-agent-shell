// Downloads: what Chrome will tell us, and what it will not.
//
// Measured, and it changed the design in the phase plan:
//
//   Browser.setDownloadBehavior   -> 'wasn't found'      (not available on a tab session)
//   Page.setDownloadBehavior      -> 'Cannot not access browser-level commands'  (blocked)
//   Page.downloadWillBegin        -> arrives, with suggestedFilename
//   Page.downloadProgress         -> arrives, with receivedBytes/totalBytes/state
//
// So the agent cannot choose where a download goes, and this module does not pretend
// otherwise. What it can do is know whether a download actually happened: a `completed`
// progress event with receivedBytes === totalBytes is Chrome's own statement, and it is
// worth far more than "the click was dispatched".
//
// The file lands where the browser puts downloads - the person's own download folder.
// The result says that plainly instead of naming a path this code cannot verify.

import { ERR, ShellError } from './const.js';

/** One in-flight download per tab: the click that starts it, and the wait that watches it. */
const watching = new Map();

/**
 * Start recording download events for a tab.
 *
 * Resolves when a download reaches a terminal state, or when the caller times out. The
 * first `downloadWillBegin` after the click is the one being watched; a page that fires
 * several is reported with the remainder counted, not hidden.
 */
export function watch(tabId, timeoutMs) {
  const entry = {
    begun: [],
    progress: new Map(),
    resolve: null,
    reject: null,
    timer: null,
    done: null,
  };
  const promise = new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  entry.timer = setTimeout(() => {
    watching.delete(tabId);
    const begun = entry.begun[0] ?? null;
    const last = begun ? entry.progress.get(begun.guid) ?? null : null;
    // entry.reject, not a bare `reject`: the executor's parameter is not in scope out
    // here, and calling it threw a ReferenceError inside the timer callback - so the
    // promise never settled and page_download hung until the test was killed. The gate
    // for the no-op control caught it.
    entry.reject?.(
      new ShellError(
        ERR.BAD_ARGS,
        begun
          ? `The download started (${begun.suggestedFilename}) but did not finish within ${timeoutMs} ms ` +
              `(${last ? `${last.receivedBytes} of ${last.totalBytes ?? '?'} bytes` : 'no progress'}).`
          : `Nothing downloaded within ${timeoutMs} ms. The control may not be a download.`,
        { tabId, suggestedFilename: begun?.suggestedFilename ?? null },
      ),
    );
  }, timeoutMs);
  watching.set(tabId, entry);
  return promise;
}

/** Stop watching, whatever happened. Safe to call when nothing is watching. */
export function unwatch(tabId) {
  const entry = watching.get(tabId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  watching.delete(tabId);
}

/** Wire Chrome's events. Called once from the worker. */
export function listen(chromeApi = chrome) {
  chromeApi.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const entry = watching.get(tabId);

    if (method === 'Page.downloadWillBegin') {
      if (!entry) return;
      entry.begun.push({
        guid: params.guid,
        suggestedFilename: params.suggestedFilename ?? null,
        url: params.url ?? null,
      });
      return;
    }

    if (method === 'Page.downloadProgress') {
      if (!entry) return;
      entry.progress.set(params.guid, {
        receivedBytes: params.receivedBytes ?? 0,
        totalBytes: params.totalBytes ?? null,
        state: params.state ?? null,
      });
      if (params.state !== 'completed' && params.state !== 'canceled') return;
      entry.done = {
        guid: params.guid,
        state: params.state,
        receivedBytes: params.receivedBytes ?? 0,
        totalBytes: params.totalBytes ?? null,
      };
      if (entry.timer) clearTimeout(entry.timer);
      // Leave the entry for the caller to unwatch, so a second terminal event for another
      // guid is not lost while the first result is being assembled.
      entry.resolve?.(entry.done);
      return;
    }
  });

  chromeApi.debugger.onDetach.addListener((source) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const entry = watching.get(tabId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject?.(new ShellError(ERR.TAB_GONE, 'The tab detached while the download was running.', { tabId }));
    watching.delete(tabId);
  });
}

/** What was seen for the tab so far: the first download, and how many others appeared. */
export function summary(tabId) {
  const entry = watching.get(tabId);
  if (!entry) return null;
  const first = entry.begun[0] ?? null;
  return {
    first,
    others: Math.max(0, entry.begun.length - 1),
    progress: first ? entry.progress.get(first.guid) ?? null : null,
  };
}
