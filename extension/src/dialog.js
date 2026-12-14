// JavaScript dialogs (alert / confirm / prompt / beforeunload).
//
// ── What was measured (Chrome 159, 2026-12-12) ──────────────────────────────
//
// The phase-09 premise was wrong, and the measurement replaced it:
//
//   * A dialog does NOT freeze the page while `chrome.debugger` is attached.
//     `confirm()` opened, Chrome auto-dismissed it ~13 ms later, and a second
//     click dispatched immediately afterwards landed normally (page counter 0 → 1).
//   * The real damage is quieter: the auto-dismiss answers **false** (and `null`
//     for `prompt`). So every yes/no flow silently takes the "no" branch while the
//     tool call reports success.
//   * Reacting *synchronously* in the `Page.javascriptDialogOpening` handler wins
//     the 13 ms race: `Page.handleJavaScriptDialog({accept: true})` called with no
//     `await` in between made the page see `true`. Proven:
//     `{opened: 1, handled: 1, errors: []}` and the page printed `returned: true`.
//
// ── What that means for the design ─────────────────────────────────────────
//
// There is no way to *hold* a dialog open and ask the user, because the only
// control Chrome gives is "answer it now". So the agent arms its intent first:
//
//   page_dialog { action: 'arm', accept: true }   ← user confirms here
//   page_click  …                                  ← the dialog opens
//   (handler answers synchronously with the armed intent)
//
// Arming is where the user's confirmation happens, which is better than answering
// after the fact: the user is told what the agent intends *before* it happens.
// With nothing armed, the default stays Chrome's - dismiss - and `status` reports
// the auto-dismissal so the agent never mistakes it for a real answer.

import { ShellError } from './const.js';
import { push } from './log.js';

/**
 * Answer the dialog through the raw API, not through debugger.sendCommand.
 *
 * `sendCommand` awaits `ensureAttached` first, and that extra hop is enough to
 * lose the ~13 ms race: measured, the armed answer then arrived too late and the
 * page still saw `false`. The event only fires for a tab that is already attached,
 * so the extra check buys nothing here anyway.
 */
function answerNow(tabId, params) {
  return chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', params);
}

const KINDS = new Set(['alert', 'confirm', 'prompt', 'beforeunload', 'pagehide']);
const ARM_TTL_MS = 30_000;

export const ERR_DIALOG_OPEN = 'DIALOG_OPEN';

/** tabId -> { kind, message, defaultPrompt, at, answered } */
const open = new Map();
/** tabId -> [{ kind, message, at, answer }] - the last few dialogs, answered or not */
const history = new Map();
/** tabId -> { accept, promptText, at, id } - the intent for the *next* dialog */
const armed = new Map();
const enabled = new Set();

/** Turn on the domain that reports dialogs. Must run right after attach. */
export async function install(tabId) {
  if (enabled.has(tabId)) return { tabId, enabled: true, reused: true };
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});
    enabled.add(tabId);
    return { tabId, enabled: true };
  } catch (err) {
    // Not fatal: the tab may be mid-navigation; the reconcile alarm retries.
    await push({ step: 'dialog-enable-failed', tabId, message: String(err?.message ?? err) });
    return { tabId, enabled: false, message: String(err?.message ?? err) };
  }
}

export function forget(tabId) {
  enabled.delete(tabId);
  open.delete(tabId);
  armed.delete(tabId);
}

export function isEnabled(tabId) {
  return enabled.has(tabId);
}

function remember(tabId, entry) {
  const list = history.get(tabId) ?? [];
  list.push(entry);
  if (list.length > 10) list.splice(0, list.length - 10);
  history.set(tabId, list);
}

export function pending(tabId) {
  const entry = open.get(tabId) ?? null;
  const intent = armed.get(tabId) ?? null;
  const recent = history.get(tabId) ?? [];
  return {
    open: Boolean(entry),
    ...(entry ? { kind: entry.kind, message: entry.message, defaultPrompt: entry.defaultPrompt, at: entry.at } : {}),
    armed: intent ? { kind: intent.kind, accept: intent.accept, hasPromptText: typeof intent.promptText === 'string' } : null,
    // The agent has to be able to see that its confirm silently failed.
    recentAutoDismissals: recent.filter((r) => r.answer === 'auto-dismissed').length,
    recent: recent.slice(-3),
  };
}

export function anyOpen() {
  return [...open.entries()].map(([tabId, entry]) => ({ tabId, ...entry }));
}

/**
 * Arm (or clear) the intent for the next dialog on this tab.
 * `null` disarms.
 */
export async function arm(tabId, intent) {
  if (!intent) {
    const had = armed.get(tabId) ?? null;
    armed.delete(tabId);
    await push({ step: 'dialog-disarmed', tabId, had: Boolean(had) });
    return { tabId, armed: null };
  }
  const entry = {
    id: `d${Date.now().toString(36)}`,
    // The one kind of dialog this intent answers. Arming for a confirm used to also
    // accept a "leave this page?" prompt, which discards unsaved work.
    kind: intent.kind ?? (typeof intent.promptText === 'string' ? 'prompt' : 'confirm'),
    accept: Boolean(intent.accept),
    ...(typeof intent.promptText === 'string' ? { promptText: intent.promptText } : {}),
    at: Date.now(),
  };
  armed.set(tabId, entry);
  await push({ step: 'dialog-armed', tabId, kind: entry.kind, accept: entry.accept, hasPromptText: 'promptText' in entry });
  return { tabId, armed: { kind: entry.kind, accept: entry.accept, hasPromptText: 'promptText' in entry } };
}

function armedIntent(tabId) {
  const entry = armed.get(tabId);
  if (!entry) return null;
  if (Date.now() - entry.at > ARM_TTL_MS) {
    armed.delete(tabId);
    return null;
  }
  return entry;
}

/**
 * Handle a dialog the instant Chrome reports it.
 *
 * MUST stay synchronous up to the `sendCommand` call: the measurement above shows
 * Chrome dismisses on its own within ~13 ms, so any `await` before answering loses
 * the race and the page silently gets `false`.
 *
 * Returns a promise for bookkeeping, but the answer is already in flight.
 */
export function onOpening(tabId, params) {
  const kind = KINDS.has(params?.type) ? params.type : (params?.type ?? 'dialog');
  const entry = {
    kind,
    message: String(params?.message ?? ''),
    defaultPrompt: params?.defaultPrompt ?? '',
    at: Date.now(),
  };
  open.set(tabId, entry);

  const armedFor = armedIntent(tabId);
  // Only a dialog of the armed kind is answered; any other is left to Chrome's
  // default (dismiss) and the intent stays armed for the dialog it was meant for.
  const intent = armedFor && armedFor.kind === kind ? armedFor : null;
  // Fire the answer immediately - no await, no queue.
  if (!intent) {
    // Nothing armed: dismiss it ourselves rather than wait for Chrome to. Chrome
    // dismisses alert and confirm on its own while the debugger is attached, but a
    // "Leave site?" dialog can be left for the debugger to answer, which freezes the
    // page with its navigation spinning and every script injection pending.
    answerNow(tabId, { accept: false }).catch(() => {});
  }
  const answerPromise = intent
    ? answerNow(tabId, {
        accept: intent.accept,
        ...(intent.accept && kind === 'prompt' && typeof intent.promptText === 'string'
          ? { promptText: intent.promptText }
          : {}),
      })
    : Promise.reject(new Error('no intent armed'));

  return answerPromise
    .then(async () => {
      armed.delete(tabId);
      remember(tabId, { ...entry, answer: intent.accept ? 'accepted' : 'dismissed', at: entry.at });
      open.delete(tabId);
      await push({ step: 'dialog-answered', tabId, kind, accept: intent.accept });
      return { answered: true, accept: intent.accept };
    })
    .catch(async () => {
      // Nothing armed, so Chrome answers for us: false / null. Recorded rather
      // than ignored, because this is the case that used to look like success.
      remember(tabId, { ...entry, answer: 'auto-dismissed', at: entry.at });
      await push({ step: 'dialog-auto-dismissed', tabId, kind, message: entry.message.slice(0, 200) });
      return { answered: false, accept: false };
    });
}

/** The dialogs Chrome or we answered on this tab since `since` (ms epoch). */
export function answeredSince(tabId, since) {
  return (history.get(tabId) ?? []).filter((e) => e.at >= since);
}

export function onClosed(tabId) {
  open.delete(tabId);
}

/**
 * Refuse before dispatching while a dialog is genuinely mid-flight.
 *
 * With this architecture that window is ~13 ms, so this is a guard against a race
 * rather than the main defence - the main defence is the armed intent and the
 * auto-dismiss reporting. It exists so a caller never dispatches into a pipeline
 * that is momentarily busy.
 */
export function assertNoDialog(tabId) {
  const entry = open.get(tabId);
  if (!entry) return;
  throw new ShellError(
    ERR_DIALOG_OPEN,
    `A ${entry.kind} dialog is being handled on this page right now. ` +
      'Call page_dialog to see its state instead of acting.',
    { tabId, kind: entry.kind },
  );
}

/** Wire Chrome's events. Called once from the worker. */
export function listen(chromeApi = chrome) {
  chromeApi.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    if (method === 'Page.javascriptDialogOpening') {
      // Synchronous hand-off: onOpening starts the answer before it returns.
      onOpening(tabId, params).catch(() => {});
    } else if (method === 'Page.javascriptDialogClosed') {
      onClosed(tabId);
    }
  });
  chromeApi.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === 'number') forget(source.tabId);
  });
}
