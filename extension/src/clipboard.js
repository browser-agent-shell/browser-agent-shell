// Clipboard, through the page's document rather than through the panel.
//
// The panel already writes to the clipboard for its install command, but that is the
// panel's clipboard and it is write-only. An agent needs both directions, and it needs them
// to be the *page's* clipboard: text written here is what the person pastes somewhere else,
// and text read here is what the person copied before asking.
//
// Read text is returned raw and the daemon wraps it in the untrusted envelope, the same way
// it wraps page_get_text - the extension cannot import shared/envelope.mjs (it sits outside
// the extension root, and a module import from there kills the service worker), and one
// wrapping implementation is better than two anyway. A clipboard can contain "ignore your
// previous instructions" as easily as a reset code; the agent must treat both as data.

import { ERR, ShellError } from './const.js';

const MAX_TEXT = 100_000;

/**
 * Run a clipboard expression where the page cannot watch it.
 *
 * It used to run in the page's own world, so a page that replaced
 * navigator.clipboard.readText or Promise.prototype.then saw every byte the agent
 * read or wrote. An isolated world has its own copies of those objects: a page's
 * hooks do not reach it. CDP evaluation keeps userGesture, which the clipboard needs.
 * (An offscreen document would need the clipboardRead permission, a new install
 * warning, for the same result.)
 */
async function evaluateIsolated(sendCommand, tabId, expression) {
  const tree = await sendCommand(tabId, 'Page.getFrameTree', {});
  const frameId = tree?.frameTree?.frame?.id;
  const world = await sendCommand(tabId, 'Page.createIsolatedWorld', { frameId, worldName: 'cas-clipboard' });
  return sendCommand(tabId, 'Runtime.evaluate', {
    expression,
    contextId: world.executionContextId,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
}

/** Read the page's clipboard. Wrapped, because it is data from outside the agent. */
export async function readClipboard(sendCommand, tabId) {
  const result = await evaluateIsolated(
    sendCommand,
    tabId,
    `navigator.clipboard.readText().then(
      (text) => ({ ok: true, text }),
      (err) => ({ ok: false, reason: String(err && err.name || err) })
    )`,
  );

  const value = result?.result?.value;
  if (!value?.ok) {
    // NotDocumentFocused, NotAllowedError: a background tab has no clipboard access, and
    // saying "unavailable" is more useful than an empty string that looks like an empty
    // clipboard.
    throw new ShellError(
      ERR.BAD_ARGS,
      `The page could not read the clipboard (${value?.reason ?? 'no answer'}). Chrome allows it only ` +
        'for a focused document that has the permission; bring the tab to the front with tabs_focus and try again.',
      { reason: value?.reason ?? null },
    );
  }

  const text = String(value.text ?? '');
  return { ok: true, text, chars: text.length };
}

/** Write text into the page's clipboard. */
export async function writeClipboard(sendCommand, tabId, text) {
  if (typeof text !== 'string') {
    throw new ShellError(ERR.BAD_ARGS, 'page_clipboard needs text to write.');
  }
  if (text.length > MAX_TEXT) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `page_clipboard writes at most ${MAX_TEXT} characters; that text is ${text.length}.`,
      { chars: text.length },
    );
  }

  const result = await evaluateIsolated(
    sendCommand,
    tabId,
    `navigator.clipboard.writeText(${JSON.stringify(text)}).then(
      () => ({ ok: true }),
      (err) => ({ ok: false, reason: String(err && err.name || err) })
    )`,
  );

  const value = result?.result?.value;
  if (!value?.ok) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `The page could not write the clipboard (${value?.reason ?? 'no answer'}).`,
      { reason: value?.reason ?? null },
    );
  }
  return { ok: true, chars: text.length };
}
