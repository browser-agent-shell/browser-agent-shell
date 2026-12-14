// Shared constants. Values here are contracts: the tests assert them and the
// panel/overlay render them, so they live in one place.

export const PALETTE = {
  WHALE: '#0C5C8C',
  WHALE_DEEP: '#063654',
  WHALE_SOFT: 'rgba(12, 92, 140, 0.42)',
  WHALE_GLOW: 'rgba(12, 92, 140, 0.17)',
  AMBER: '#B45309',
  GREY: '#6B7280',
  RED: '#B91C1C',
  BADGE_FG: '#FFFFFF',
};

// Overlay copy is English on purpose: it is a safety label, not page content and
// not translated with the page or the extension UI (README §7.3.3).
export const LABELS = {
  RUNNING: 'Agent is controlling this tab',
  PAUSED: 'Paused',
  PAUSED_BY_USER: 'Paused, you took control',
  GRANT: (host) => `Waiting for your permission: ${host}`,
  CONFIRM: 'Waiting for you to confirm send',
  DIALOG: (kind) => (kind === 'beforeunload' ? 'This page is asking to leave' : `This page is asking: ${kind}`),
  DISCONNECTED: 'Agent disconnected',
};

export const STORAGE = {
  SESSION: 'cas.session',
  LOG: 'log',
  GRANTS: 'cas.grants',
  AUDIT: 'cas.audit',
};

// YIELDING is retained as a name because the panel and docs refer to the
// transition, but the lease now moves to YIELDED in one step (see lease.js).
export const LEASE = { IDLE: 'IDLE', HELD: 'HELD', YIELDING: 'YIELDING', YIELDED: 'YIELDED' };

// Dispatch window: events inside ±DISPATCH_WINDOW_MS of an agent dispatch are
// assumed to be the agent's own. The plan caps this at 50 ms and requires
// lowering it if a human event is ever seen later than 120 ms.
export const DISPATCH_WINDOW_MS = 50;
export const USER_IDLE_MS = 600;
export const TARGET_MIN = 0;

export const ERR = {
  DEVTOOLS_CONFLICT: 'DEVTOOLS_CONFLICT',
  TAB_GONE: 'TAB_GONE',
  ATTACH_FAILED: 'ATTACH_FAILED',
  NO_TARGET: 'NO_TARGET',
  PRIVILEGED_PAGE: 'PRIVILEGED_PAGE',
  PAUSED: 'PAUSED',
  LEASE_LOST: 'LEASE_LOST',
  SENSITIVE: 'SENSITIVE_FIELD',
  NO_GRANT: 'ORIGIN_NOT_GRANTED',
  NEEDS_CONFIRM: 'NEEDS_CONFIRM',
  NOT_OWNED: 'TAB_NOT_OWNED',
  NAV_CANCELLED: 'NAVIGATION_CANCELLED',
  STALE_REF: 'STALE_REF',
  BAD_ARGS: 'BAD_ARGS',
  FOCUS_MISMATCH: 'FOCUS_MISMATCH',
};

export class ShellError extends Error {
  constructor(code, message, extra = {}) {
    // The code is part of the message on purpose: every refusal has to be
    // diagnosable from the text alone, because that is all an MCP client, a log
    // line or a thrown error across a message channel reliably preserves.
    super(`${message} (${code})`);
    this.name = 'ShellError';
    this.code = code;
    this.extra = extra;
  }
  toJSON() {
    return { ok: false, code: this.code, message: this.message, ...this.extra };
  }
}
