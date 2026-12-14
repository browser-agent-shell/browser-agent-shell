// Files: what may be handed to a page, and how a file reaches one.
//
// Two rules live here and nowhere else, because two copies of a deny list is two lists
// that will drift, and the one that drifts will be the one that stops blocking ~/.ssh.
//
//   1. An upload is the only action where a page reads the person's disk and the agent
//      picks the path. The pairing secret is a file on that disk, so the floor is here.
//   2. The picker a person would use is an OS window that chrome.debugger cannot fill.
//      Page.setInterceptFileChooserDialog turns a click into an event that names the
//      input the picker would have used, which is better than guessing a selector: it
//      works when the input is hidden, when the page renames it, and when the page
//      creates it only in response to the click.

import { ERR, ShellError } from './const.js';

/**
 * Paths that must never be handed to a page.
 *
 * Matched case-insensitively against the whole path, so a Windows path and a macOS path
 * are both caught without pretending the two are the same string.
 */
const UPLOAD_DENY = [
  '/.browser-agent-shell/',
  // The pre-rename directory. An install that upgrades rather than reinstalls keeps
  // its pairing secret there, so dropping this line would make the old key uploadable.
  '/.chrome-agent-shell/',
  '/.ssh/',
  '/.aws/',
  '/.gnupg/',
  '/.kube/',
  '/.docker/config.json',
  '/.config/gcloud/',
  '/library/keychains/',
  '/.netrc',
  '/.git-credentials',
  '/.npmrc',
  '/.pypirc',
  '/.config/gh/',
  '/.envrc',
  '/.password-store/',
  // Browser profiles: cookies, saved passwords and session tokens.
  '/library/application support/google/chrome/',
  '/library/application support/chromium/',
  '/.config/google-chrome/',
  '/.config/chromium/',
  '/appdata/local/google/chrome/user data/',
];

/** Key and certificate files, whatever directory they sit in. */
const KEY_FILE = /\.(pem|key|p12|pfx)$/;

/** A private key file, whatever directory it sits in. */
const PRIVATE_KEY = /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/;
/** An environment file: the usual place a project keeps its secrets. */
const ENV_FILE = /(^|\/)\.env(\.|$)/;

/**
 * Why this path must not be uploaded, or null when it is fine.
 * Exported for the unit test that walks the whole deny list.
 */
export function uploadRefusal(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/').toLowerCase();
  const owner = UPLOAD_DENY.find((needle) => normalized.includes(needle));
  if (owner) return { code: 'credential-store', detail: owner, phrase: 'a credential store' };
  if (PRIVATE_KEY.test(normalized)) {
    return { code: 'private-key', detail: 'id_rsa / id_ed25519 and friends', phrase: 'a private key' };
  }
  if (ENV_FILE.test(normalized)) return { code: 'env-file', detail: '.env', phrase: 'an environment file' };
  if (KEY_FILE.test(normalized)) return { code: 'private-key', detail: '.pem / .key / .p12', phrase: 'a key file' };
  return null;
}

/** Refuse a whole list of paths before anything is attached. Absolute paths only. */
export function assertUploadable(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'page_upload needs a non-empty paths array.');
  }
  if (paths.length > 10) {
    throw new ShellError(ERR.BAD_ARGS, 'at most 10 files in one call.');
  }
  for (const one of paths) {
    if (typeof one !== 'string' || !/^(\/|[A-Za-z]:[\\/])/.test(one)) {
      throw new ShellError(ERR.BAD_ARGS, `Needs an absolute path; got ${JSON.stringify(one)}.`);
    }
    const refusal = uploadRefusal(one);
    if (refusal) {
      throw new ShellError(
        ERR.BAD_ARGS,
        `Refusing ${one}: it is ${refusal.phrase} (${refusal.detail}). An upload makes the file readable by the page.`,
        { path: one, reason: refusal.code },
      );
    }
  }
  return paths;
}

// ── file chooser interception ────────────────────────────────────────────────

/** One pending chooser per tab: the click that opens one, and the wait that answers it. */
const pending = new Map();

/**
 * Arm interception for one tab.
 *
 * Only while a page_upload call is running: with the interceptor on, a real person
 * clicking the same button gets no picker at all. That is why disarm runs in a finally
 * and why the arm is per-call rather than per-session.
 */
export async function armChooser(tabId, sendCommand) {
  await sendCommand(tabId, 'Page.enable').catch(() => {});
  await sendCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
  const waiter = { resolve: null, reject: null, timer: null, opened: null };
  const promise = new Promise((resolve, reject) => {
    waiter.resolve = resolve;
    waiter.reject = reject;
  });
  pending.set(tabId, waiter);
  return promise;
}

/** Disarm, and drop any waiter so a late event cannot resolve a finished call. */
export async function disarmChooser(tabId, sendCommand) {
  const waiter = pending.get(tabId);
  if (waiter) {
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.reject?.(new ShellError(ERR.BAD_ARGS, 'The file chooser was not used.', { tabId }));
    pending.delete(tabId);
  }
  await sendCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
}

/** Wire Chrome's events. Called once from the worker. */
export function listen(chromeApi = chrome) {
  chromeApi.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    if (method !== 'Page.fileChooserOpened') return;
    const waiter = pending.get(tabId);
    if (!waiter) return;
    // The event carries the node the picker would have used. Setting files on it is the
    // same thing the picker does once it closes, so the page sees a normal selection.
    waiter.opened = params;
    waiter.resolve(params);
  });
  chromeApi.debugger.onDetach.addListener((source) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const waiter = pending.get(tabId);
    if (waiter) {
      waiter.reject?.(new ShellError(ERR.TAB_GONE, 'The tab detached before the chooser opened.', { tabId }));
      pending.delete(tabId);
    }
  });
}
