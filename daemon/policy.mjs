// Daemon-side policy: the small, honest gate in front of the job queue.
//
// It is not a second copy of the extension's safety logic. The extension owns the
// real DOM facts (sensitive fields, grants, lease, ownership) and its refusals are
// passed through unchanged. This module adds the two checks the daemon can make
// without guessing:
//
//   1. Kill switch. When the user pauses, action tools are blocked here as well
//      as in the extension and the overlay — defence in depth, so a bug in one
//      layer cannot silently keep driving tabs. Read tools stay allowed.
//   2. Privileged pages. chrome://, chrome-extension://, edge://, about:,
//      devtools://, file:// and the Web Store are never navigated to. The
//      extension checks this too; refusing at the daemon gives the agent a clear
//      PRIVILEGED_PAGE before a job is queued.
//
// Deliberately absent: any heuristic about sensitive page_type intent. The
// extension has the actual field metadata; duplicating that here would drift.

import { getTool, isReadTool } from '../shared/mcp-tools.mjs';

export const ERR = Object.freeze({
  PAUSED: 'PAUSED',
  PRIVILEGED_PAGE: 'PRIVILEGED_PAGE',
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
});

const PRIVILEGED_SCHEMES = ['chrome:', 'chrome-extension:', 'edge:', 'about:', 'devtools:', 'file:'];
// chrome.google.com/webstore is the documented shape; chromewebstore.google.com
// is the host Chrome actually sends users to today.
const WEBSTORE_HOSTS = ['chrome.google.com/webstore', 'chromewebstore.google.com'];

/**
 * Why this URL must not be navigated to, or null when it is fine.
 * A URL that cannot be parsed is left to the extension, which reports BAD_ARGS.
 */
export function privilegedUrlReason(url) {
  if (typeof url !== 'string') return null;
  // view-source: and friends wrap another URL; unwrap before judging the scheme.
  const raw = url.trim().toLowerCase().replace(/^(view-source|blob):/, '');
  if (raw === '') return null;
  const scheme = PRIVILEGED_SCHEMES.find((candidate) => raw.startsWith(candidate));
  if (scheme) {
    return `Refusing to navigate to a ${scheme}// page: the agent never drives browser UI or local files.`;
  }
  const bare = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  if (WEBSTORE_HOSTS.some((host) => bare === host || bare.startsWith(`${host}/`))) {
    return 'Refusing to navigate to the Chrome Web Store: extensions are installed by the user, not by the agent.';
  }
  return null;
}

let paused = false;
let pausedReason = null;
let pausedAt = null;

/** Flip the daemon-side kill switch. Reads stay allowed; every action tool is refused. */
export function setPaused(next, { reason = 'panel' } = {}) {
  paused = Boolean(next);
  pausedReason = paused ? reason : null;
  pausedAt = paused ? Date.now() : null;
  return state();
}

export function isPaused() {
  return paused;
}

export function state() {
  return { paused, reason: pausedReason, at: pausedAt };
}

/**
 * Decide whether a tool call may be queued.
 * Returns { allow:true } or { allow:false, code, message }.
 */
export function evaluate({ tool, args = {} } = {}) {
  const definition = getTool(tool);
  if (!definition) {
    return { allow: false, code: ERR.UNKNOWN_TOOL, message: `Unknown tool "${String(tool)}".` };
  }

  if (paused && !isReadTool(tool)) {
    return {
      allow: false,
      code: ERR.PAUSED,
      message:
        'Paused. The user has stopped the agent, so no action tools run — not even a queued one. ' +
        'Read tools are still allowed.',
    };
  }

  if (tool === 'page_navigate') {
    const reason = privilegedUrlReason(args?.url);
    if (reason) return { allow: false, code: ERR.PRIVILEGED_PAGE, message: reason };
  }

  return { allow: true };
}
