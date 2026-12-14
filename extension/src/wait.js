// Waiting for a condition, instead of sleeping and hoping.
//
// The whole session that led to this phase was built on fixed sleeps: five seconds after a
// click, fifteen for a model to answer. That is too slow when the page is fast and still
// wrong when it is slow - the agent had no way to know "it is done" except by guessing.
//
// The wait itself runs inside the page, in one Runtime.evaluate with awaitPromise. Polling
// from the service worker would mean ten round trips a second over CDP while the page is
// being driven, which is the opposite of what a waiting tool should cost.

import { ERR, ShellError } from './const.js';

/** What a wait may ask for. Kept as a set so an unknown kind is refused by name. */
export const WAIT_KINDS = Object.freeze(['selector', 'text', 'idle', 'navigation']);

/**
 * Run a condition wait inside the page.
 *
 * Self-contained, because executeScript / Runtime.evaluate drops module scope.
 * Resolves with { ok, waitedMs, ... } and never rejects: a timeout is an answer, and the
 * caller decides what to do with it. A rejection here would turn "it did not happen yet"
 * into an exception, which is exactly the wrong shape for a waiting tool.
 */
export function waitInPage({ kind, selector, text, state, quietMs, timeoutMs, startDocumentId }) {
  const started = Date.now();
  const done = (extra) => ({ ok: true, waitedMs: Date.now() - started, ...extra });

  return new Promise((resolve) => {
    let finished = false;
    let observer = null;
    let timer = null;

    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (observer) observer.disconnect();
      if (timer) clearInterval(timer);
      resolve(result);
    };

    const elapsed = () => Date.now() - started;
    const expired = () => elapsed() >= timeoutMs;

    if (kind === 'selector') {
      const check = () => {
        const found = document.querySelectorAll(selector);
        const count = found.length;
        // Shown means a box a person could see. offsetParent was the old test, and it is
        // null for every position:fixed element, so an open modal counted as hidden.
        const shown = (el) => {
          if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        if (state === 'hidden') {
          // Gone counts as hidden: a spinner that is removed is the usual case.
          if (count === 0 || [...found].every((el) => !shown(el))) return finish(done({ matched: { selector, count, state } }));
        } else if (state === 'detached') {
          if (count === 0) return finish(done({ matched: { selector, count, state } }));
        } else if (state === 'attached') {
          if (count > 0) return finish(done({ matched: { selector, count, state } }));
        } else {
          // visible: has a box and is not hidden by CSS.
          const visible = [...found].find(shown);
          if (visible) return finish(done({ matched: { selector, count, state } }));
        }
        if (expired()) {
          // Report what is there now, not just "timed out": the caller has to decide
          // whether the selector is wrong or the page is slow.
          return finish({ ok: false, timedOut: true, waitedMs: elapsed(), matched: { selector, count, state } });
        }
      };
      check();
      if (finished) return;
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      timer = setInterval(check, 100);
      return;
    }

    if (kind === 'text') {
      const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const needle = norm(text);
      const check = () => {
        const body = document.body ? norm(document.body.innerText || document.body.textContent) : '';
        if (body.includes(needle)) return finish(done({ matched: { text, found: true } }));
        if (expired()) {
          return finish({
            ok: false,
            timedOut: true,
            waitedMs: elapsed(),
            matched: { text, found: false, saw: (body || '').slice(0, 120) },
          });
        }
      };
      check();
      if (finished) return;
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      timer = setInterval(check, 100);
      return;
    }

    if (kind === 'idle') {
      // Local-only approximation: DOM mutations and resource timing entries. The service
      // worker adds the network side, because it can see requests the page never exposes.
      let lastChange = Date.now();
      const touch = () => { lastChange = Date.now(); };
      observer = new MutationObserver(touch);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      timer = setInterval(() => {
        const quiet = Date.now() - lastChange >= quietMs;
        if (quiet) return finish(done({ matched: { quietMs } }));
        if (expired()) {
          return finish({
            ok: false,
            timedOut: true,
            waitedMs: elapsed(),
            matched: { quietMs, stillChanging: true },
          });
        }
      }, 50);
      return;
    }

    // navigation
    const check = () => {
      if (document.readyState === 'complete') {
        return finish(done({ matched: { readyState: document.readyState } }));
      }
      if (expired()) {
        return finish({ ok: false, timedOut: true, waitedMs: elapsed(), matched: { readyState: document.readyState } });
      }
    };
    check();
    if (finished) return;
    document.addEventListener('readystatechange', check);
    timer = setInterval(check, 100);
  });
}

/** Read the document identity and location, for the navigation case. */
export function readDocument() {
  return {
    documentId: (() => {
      const store = globalThis.__agentShellRefs;
      return store?.documentId ?? null;
    })(),
    url: location.href,
    title: document.title,
    readyState: document.readyState,
  };
}

/** Refuse a wait that would not end, before anything reaches the page. */
export function assertWaitArgs({ kind, timeoutMs }) {
  if (!WAIT_KINDS.includes(kind)) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `page_wait_for needs kind to be one of ${WAIT_KINDS.join(', ')}; got ${JSON.stringify(kind)}.`,
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `page_wait_for needs timeoutMs between 100 and 30000; got ${JSON.stringify(timeoutMs)}. A wait with no ceiling is a hang.`,
    );
  }
}
