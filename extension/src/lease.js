// Control lease: the agent and the user never drive one tab at the same time.
//
// What is measured and what is assumed (phase 04 T04.1):
//   * MEASURED  a pointermove with buttons: 0 while the agent holds buttons: 1
//               is the user — no CDP dispatch ever produces that.
//   * MEASURED  isTrusted is useless here: CDP events are trusted too.
//   * ASSUMED   keydown / wheel / scroll cannot be told apart by event
//               properties (never measured — see docs/stable-verification.md),
//               so they are classified purely by the dispatch window.
//
// The dispatch window is the internal flag + time window from T04.2: while the
// agent is dispatching (and DISPATCH_WINDOW_MS after), events are the agent's.
// Anything outside it is the user's.

import { DISPATCH_WINDOW_MS, ERR, LEASE, ShellError, STORAGE, USER_IDLE_MS } from './const.js';
import { push } from './log.js';

let state = LEASE.IDLE;
let dispatching = false;
let dispatchToken = 0;
let lastHumanAt = 0;
let lastAgentAt = 0;
let paused = false;
let pauseReason = null;
let releasing = false;
/** Audit trail of lease losses, most recent last. Mirrored into session storage. */
const yields = [];

function now() {
  return Date.now();
}

async function persist() {
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  await chrome.storage.session.set({
    [STORAGE.SESSION]: {
      ...(got[STORAGE.SESSION] ?? {}),
      lease: { state, paused, lastHumanAt, lastAgentAt, yields: yields.slice(-20) },
    },
  });
}

export function getState() {
  return state;
}

export function isHeld() {
  return state === LEASE.HELD && !paused;
}

export function isPaused() {
  return paused;
}

export function snapshot() {
  return {
    state,
    paused,
    pauseReason,
    dispatching,
    lastHumanAt,
    lastAgentAt,
    yields: yields.slice(-20),
    held: isHeld(),
  };
}

/** Agent asks for control. Refused while paused or during the user's idle hold-off. */
export async function acquire({ reason = 'agent-request' } = {}) {
  if (paused) throw new ShellError(ERR.PAUSED, 'Paused. Resume before the agent can act.');
  if (state === LEASE.YIELDED && now() - lastHumanAt < USER_IDLE_MS) {
    return { ok: false, state, reason: 'user-active' };
  }
  state = LEASE.HELD;
  await persist();
  await push({ step: 'lease-acquired', reason });
  return { ok: true, state };
}

/**
 * Give control back to the user.
 *
 * State goes straight to YIELDED. An earlier version parked in YIELDING until
 * the in-flight drag released the button, which left a window where a second
 * acquire() succeeded — the agent could take control back while the user was
 * still holding the mouse. The release still has to happen (`finishYield` is
 * kept so the drag path can say so), but it no longer gates the state.
 */
export async function yieldToUser(reason) {
  lastHumanAt = now();
  yields.push({ at: lastHumanAt, reason });
  state = LEASE.YIELDED;
  await persist();
  await push({ step: 'lease-yielded', reason });
  return { ok: true, state };
}

/**
 * Drop a lease the agent still holds, after an action threw.
 *
 * Without this a failed action left the lease HELD forever: the next call would
 * see "already held" and the panel would claim the agent is controlling a tab it
 * had already given up on. A yield to the user is left alone — that state is the
 * user's, not the agent's, and releasing it would lose the hold-off.
 */
export async function release() {
  if (state !== LEASE.HELD) return { state };
  state = LEASE.IDLE;
  await persist();
  return { state };
}

/**
 * Release at the end of a completed action.
 *
 * The lease is a per-action hold, not a session: between actions the agent is not
 * driving anything, so holding it means the *next* stray mouse movement over the
 * page (a hand resting on the mouse, the OS pointer settling) is read as a
 * takeover and the following call is refused with LEASE_LOST. Measured on Chrome
 * 159: consecutive clicks failed at click 1–8 with the pointer 700–800 px from the
 * agent's cursor and no action in flight.
 *
 * YIELDED is left untouched — that state belongs to the user and carries the
 * idle hold-off.
 */
export async function releaseIfHeld() {
  return release();
}

/** Idempotent; kept so the drag path can record that the button was released. */
export async function finishYield() {
  state = LEASE.YIELDED;
  await persist();
}

/**
 * Record human input observed by the content script.
 * Returns { transitioned } so the caller knows whether it must abort work.
 */
export async function observeHuman(kind, detail = {}) {
  // Only a signal that arrives while the agent holds control can take control
  // away. An event while IDLE has nothing to release, and letting it set YIELDED
  // meant a stray move between two actions poisoned the *next* one: the agent got
  // "you are using the tab" for a tab nobody was touching. Observed on Chrome 159
  // as a flaky first click.
  if (state !== LEASE.HELD) {
    if (state === LEASE.YIELDED) lastHumanAt = now();
    return { transitioned: false, state };
  }
  lastHumanAt = now();
  const wasHeld = state === LEASE.HELD;
  // YIELDED immediately: the agent must not be able to squeeze another dispatch
  // in between "the user touched the tab" and "we finished letting go".
  state = LEASE.YIELDED;
  yields.push({ at: lastHumanAt, reason: kind, ...detail });
  await persist();
  await push({ step: 'human-input', kind, ...detail, wasHeld });
  return { transitioned: wasHeld, state };
}

/**
 * Wrap an agent dispatch. Sets the internal flag and closes the dispatch window
 * one tick later, so the agent's own events pass through as the agent's.
 */
export async function guard(fn) {
  if (paused) throw new ShellError(ERR.PAUSED, 'Paused. Resume before the agent can act.');
  dispatching = true;
  lastAgentAt = now();
  const token = ++dispatchToken;
  try {
    return await fn();
  } finally {
    setTimeout(() => {
      if (token === dispatchToken) dispatching = false;
    }, DISPATCH_WINDOW_MS);
  }
}

/** Throws unless the agent currently holds the lease. Used between drag points. */
export function assertHeld() {
  if (paused) throw new ShellError(ERR.PAUSED, 'Paused by the user.');
  if (state !== LEASE.HELD) throw new ShellError(ERR.LEASE_LOST, 'You took control; the agent stopped.');
}

export async function setPaused(value, { reason = 'pause-button' } = {}) {
  paused = Boolean(value);
  pauseReason = paused ? reason : null;
  if (paused) {
    state = LEASE.IDLE;
    releasing = true;
  } else {
    releasing = false;
    state = LEASE.IDLE;
  }
  await persist();
  await push({ step: paused ? 'paused' : 'resumed', reason });
  return snapshot();
}

export function isReleasing() {
  return releasing;
}

/** Restore state after a worker restart. */
export async function restore() {
  const got = await chrome.storage.session.get(STORAGE.SESSION);
  const saved = got[STORAGE.SESSION]?.lease;
  if (saved) {
    paused = Boolean(saved.paused);
    yields.length = 0;
    yields.push(...(saved.yields ?? []));
    lastHumanAt = saved.lastHumanAt ?? 0;
    lastAgentAt = saved.lastAgentAt ?? 0;
    // A lease is never restored as held: the worker that held it is gone.
    state = LEASE.IDLE;
  }
  return snapshot();
}

export const __testing = { reset() {
  state = LEASE.IDLE;
  dispatching = false;
  paused = false;
  pauseReason = null;
  yields.length = 0;
  lastHumanAt = 0;
  lastAgentAt = 0;
} };
