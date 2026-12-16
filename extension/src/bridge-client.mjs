// Extension side of the daemon bridge.
//
// The daemon cannot push: MV3 service workers have no EventSource, so the
// extension long-polls for jobs instead (daemon/README.md explains why). This
// module owns that loop, the HMAC signing, and the proof check.
//
// No token is stored anywhere in the browser: every request presents a nonce the
// daemon issued, signs it, and the daemon's reply is verified before its body is
// trusted.

import { push } from './log.js';
import { isPaused } from './lease.js';
import { runAsClient } from './tabs.js';

const DEFAULTS = { port: 8899, host: '127.0.0.1', waitMs: 20000, retryMs: 1500 };
/** Must match `name` in the host manifest written by extension/src/install-host.mjs. */
export const NATIVE_HOST = 'com.browser_agent_shell';
const ALARM = 'cas-bridge-poll';

let config = { ...DEFAULTS };
let secretBytes = null;
let running = false;
let loopPromise = null;

/**
 * Why the bridge is or is not working, in the terms a person can act on.
 *
 * The panel used to have no way to tell "the daemon is not installed" from "the
 * daemon is installed and I am talking to it", so it reported "Connected, idle"
 * in both cases. For someone who installed the extension from a store that is the
 * worst possible answer: it looks fine, and nothing tells them what is missing.
 *
 *   no-host     the native messaging host is not registered on disk
 *   no-secret   the host answered but could not provision a secret
 *   unreachable the secret is known but nothing is listening on the port
 *   unauthorized the daemon is there and refused our signature
 *   ok          a signed request completed
 */
let health = {
  state: 'unknown',
  detail: null,
  lastOkAt: null,
  lastAttemptAt: null,
  hostError: null,
};

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base64ToBytes(b64) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacHex(message) {
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function configure({ port, host, secretBase64, secretText } = {}) {
  if (Number.isFinite(port)) config.port = port;
  if (host) config.host = host;
  if (secretBase64) secretBytes = base64ToBytes(secretBase64);
  else if (secretText) secretBytes = new TextEncoder().encode(secretText);
  else {
    const got = await chrome.storage.local.get('bridge.secret');
    const stored = got['bridge.secret'];
    if (stored) {
      secretBytes = stored.base64 ? base64ToBytes(stored.base64) : new TextEncoder().encode(String(stored.text ?? stored));
    }
  }
  const got = await chrome.storage.local.get('bridge.config');
  if (got['bridge.config']?.port && !port) config.port = got['bridge.config'].port;
  if (got['bridge.config']?.host && !host) config.host = got['bridge.config'].host;
  return { ...config, hasSecret: Boolean(secretBytes) };
}

export function isConfigured() {
  return Boolean(secretBytes);
}

export function status() {
  return {
    ...config,
    hasSecret: Boolean(secretBytes),
    running,
    health: { ...health },
  };
}

function baseUrl() {
  return `http://${config.host}:${config.port}`;
}

/** One signed request. Verifies the daemon's proof before returning the body. */
async function signedFetch(method, pathname, body, extraHeaders = {}) {
  if (!secretBytes) throw new Error('bridge is not configured with a secret');

  const challenge = await fetch(`${baseUrl()}/challenge`);
  if (!challenge.ok) throw new Error(`challenge failed: HTTP ${challenge.status}`);
  const { nonce } = await challenge.json();
  if (!nonce) throw new Error('challenge returned no nonce');

  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = now();
  // The daemon verifies the path without its query string, so sign it that way.
  const signedPath = pathname.split('?')[0];
  const signature = await hmacHex(`${nonce}.${ts}.${method}.${signedPath}.${await sha256Hex(raw)}`);

  const res = await fetch(`${baseUrl()}${pathname}`, {
    method,
    headers: {
      'x-cas-nonce': nonce,
      'x-cas-ts': String(ts),
      'x-cas-hmac': signature,
      ...extraHeaders,
      ...(raw ? { 'content-type': 'application/json' } : {}),
    },
    body: raw || undefined,
  });

  // Always verify the proof: a response without a valid one is not the daemon.
  const proof = res.headers.get('x-cas-proof');
  const expected = await hmacHex(`${nonce}.ok`);
  if (proof !== expected) {
    throw new Error(`bridge reply failed proof verification (HTTP ${res.status})`);
  }

  if (res.status === 204) return { status: 204, body: null };
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed };
}

/** Map a bridge tool name to the worker entry point. */
function callTool(name, args) {
  const api = globalThis.__agentShell;
  if (!api) throw new Error('worker API is not available');
  const map = {
    tabs_list: 'tabsList',
    page_snapshot: 'pageSnapshot',
    page_screenshot: 'pageScreenshot',
    page_frames: 'pageFrames',
    page_navigate: 'pageNavigate',
    page_click: 'pageClick',
    page_type: 'pageType',
    page_key: 'pageKey',
    page_drag: 'pageDrag',
    page_scroll: 'pageScroll',
    page_dialog: 'pageDialog',
    page_find: 'pageFind',
    page_get_text: 'pageGetText',
    page_console: 'pageConsole',
    page_mouse_down: 'pageMouseDown',
    page_mouse_up: 'pageMouseUp',
    page_mouse_move: 'pageMouseMove',
    page_hold_key: 'pageHoldKey',
    page_cursor_position: 'pageCursorPosition',
    page_batch: 'pageBatch',
    update_plan: 'updatePlan',
    resize_window: 'resizeWindow',
    zoom: 'zoomPage',
    tabs_create: 'tabsCreate',
    tabs_close: 'tabsClose',
    tabs_focus: 'tabsFocus',
    page_upload: 'pageUpload',
    page_select: 'pageSelect',
    page_drop_files: 'pageDropFiles',
    page_download: 'pageDownload',
    page_wait_for: 'pageWaitFor',
    page_auth: 'pageAuth',
    page_pdf: 'pagePdf',
    page_clipboard: 'pageClipboard',
    page_permission: 'pagePermission',
    group_update: 'groupUpdate',
  };
  const fnName = map[name];
  if (!fnName) throw Object.assign(new Error(`unknown tool: ${name}`), { code: 'UNKNOWN_TOOL' });
  return api[fnName](args ?? {});
}

// Used when the daemon does not say how long a job may run (a daemon before 0.1.1).
const DEFAULT_EXEC_MS = 90_000;

/**
 * Run one job, but never for longer than the daemon will wait for it.
 *
 * The poll loop runs one job at a time, so a tool call that never settles (a page
 * frozen by a dialog, an injection into a document that is going away) used to stop
 * every later job from being picked up until the browser restarted. Past the
 * deadline the loop moves on; the call is abandoned, not cancelled, so the result
 * says it may still have acted.
 */
async function runJob(job) {
  const execMs = Number(job.execMs) > 0 ? Number(job.execMs) : DEFAULT_EXEC_MS;
  // Report a little before the daemon gives up, so the agent hears why.
  const deadline = Math.max(1_000, execMs - 2_000);
  let timer;
  try {
    // Ownership checks inside the call are per MCP client.
    const call = runAsClient(job.clientId, () => callTool(job.tool, job.args));
    const expired = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            Object.assign(
              new Error(
                `${job.tool} did not finish within ${Math.round(deadline / 1000)} s in the browser, ` +
                  'so the extension stopped waiting and took the next job. It may still have acted: ' +
                  'check the page before retrying. A page frozen by a dialog is the usual cause.',
              ),
              { code: 'TOOL_STUCK' },
            ),
          ),
        deadline,
      );
    });
    const result = await Promise.race([call, expired]);
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? 'ERROR',
      message: String(err?.message ?? err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** One poll iteration. Returns what happened, for tests and for the log. */
export async function pollOnce() {
  // The pause state rides on every poll, so the daemon re-learns it after a restart.
  const paused = isPaused();
  // Without `wait` the daemon answers at once and the loop spins at full speed.
  const { status: code, body } = await signedFetch('GET', `/jobs?wait=${config.waitMs}`, undefined, { 'x-cas-paused': paused ? '1' : '0' });
  if (code === 204 || !body?.job) return { job: null };
  const job = body.job;
  // Tell the daemon the job is starting, so a later RESULT_TIMEOUT can say it ran.
  // Not awaited: a slow ack must not delay the action.
  signedFetch('POST', `/jobs/${job.id}/ack`, {}).catch(() => {});
  const outcome = await runJob(job);
  await signedFetch('POST', `/jobs/${job.id}/result`, outcome).catch((err) =>
    push({ step: 'bridge-result-failed', jobId: job.id, message: String(err?.message ?? err) }),
  );
  return { job, outcome };
}

/**
 * Tell the daemon to stop (or resume) accepting action tools.
 *
 * Why the extension drives it: Pause is the user's button, and the user only
 * presses it in the panel - but the daemon must also refuse, or an agent could
 * keep working through a wedged extension. Best-effort on purpose: if the daemon
 * is not reachable the extension's own refusal still holds, so a Pause never
 * fails just because the bridge is down.
 */
export async function setPaused(paused) {
  if (!secretBytes) return { ok: false, reason: 'not-configured' };
  try {
    const { status: code, body } = await signedFetch('POST', '/control/pause', { paused: Boolean(paused) });
    return { ok: code === 200 && body?.ok !== false, paused: body?.paused ?? null };
  } catch (err) {
    await push({ step: 'bridge-pause-failed', paused: Boolean(paused), message: String(err?.message ?? err) });
    return { ok: false, reason: 'unreachable' };
  }
}

/**
 * Ask the native messaging host where the daemon is.
 *
 * This is the whole point of the host: no secret is typed, pasted or stored in a
 * shell history. Chrome starts the host, the host reads the daemon's 0600 session
 * file, and the answer arrives here.
 *
 * Returns { ok, port?, secret?, code?, message? }. Never throws: an absent host is
 * a normal state (the person has not installed it yet), not an error to escalate.
 */
export function handshakeWithHost(hostName = NATIVE_HOST) {
  return new Promise((resolve) => {
    let port;
    try {
      port = chrome.runtime.connectNative(hostName);
    } catch (err) {
      resolve({ ok: false, code: 'HOST_UNAVAILABLE', message: String(err?.message ?? err) });
      return;
    }

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        port.disconnect();
      } catch {
        /* already gone */
      }
      resolve(value);
    };

    port.onMessage.addListener((message) => {
      if (message?.ok && Number.isInteger(message.port) && typeof message.secret === 'string') {
        finish({ ok: true, port: message.port, secret: message.secret, host: message.host ?? '127.0.0.1' });
      } else {
        finish({
          ok: false,
          code: 'HOST_REFUSED',
          // The host's own reason, kept separate: the daemon not running and a
          // broken install are both refusals, and need different instructions.
          hostCode: message?.code ?? null,
          message: message?.message ?? 'the host refused to hand over a session',
        });
      }
    });

    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      finish({
        ok: false,
        code: 'HOST_DISCONNECTED',
        message: err?.message ?? 'the host exited without answering',
      });
    });

    try {
      port.postMessage({ type: 'config' });
    } catch (err) {
      finish({ ok: false, code: 'HOST_SEND_FAILED', message: String(err?.message ?? err) });
    }

    // A host that never answers must not hang boot forever.
    setTimeout(() => finish({ ok: false, code: 'HOST_TIMEOUT', message: 'the host did not answer' }), 5000);
  });
}

/**
 * Which piece of setup is missing, from the failure the host produced.
 *
 *   no-host        nothing is registered on disk for Chrome to launch
 *   unreachable    the host is there and says the daemon is not running
 *   host-error     the host ran but did not answer
 *   no-secret      the host answered and refused to hand over a session
 */
function classifyHostFailure(answer = {}) {
  const message = String(answer.message ?? '');
  const code = String(answer.code ?? '');

  if (code === 'HOST_UNAVAILABLE') return 'no-host';
  if (code === 'HOST_TIMEOUT' || code === 'HOST_SEND_FAILED') return 'host-error';
  if (code === 'HOST_DISCONNECTED' && /not found|forbidden|not installed|no such/i.test(message)) {
    return 'no-host';
  }
  if (code === 'HOST_REFUSED' && /DAEMON_NOT_RUNNING|DAEMON_STALE|session file/i.test(`${answer.hostCode ?? ''} ${message}`)) {
    return 'unreachable';
  }
  if (code === 'HOST_REFUSED') return 'host-error';
  if (code === 'HOST_DISCONNECTED') return 'host-error';
  return 'no-secret';
}

/**
 * Configure from the host when it is available, otherwise fall back to whatever is
 * already stored. Called on every boot, so a daemon restart is picked up without a
 * reload - the port and secret in the session file are the current ones.
 */
export async function configureFromHost({ hostName = NATIVE_HOST } = {}) {
  const answer = await handshakeWithHost(hostName);
  if (!answer.ok) {
    // Keep any stored configuration working; only report why the host path failed.
    health = {
      ...health,
      // Classified by what Chrome and the host actually said, not by which call
      // returned. "Specified native messaging host not found" arrives as a
      // disconnect, and reporting that as "installed but no secret" told a person
      // with nothing installed to re-run an installer they never ran.
      state: classifyHostFailure(answer),
      detail: String(answer.message ?? answer.code ?? '').slice(0, 300),
      hostError: {
        code: answer.code ?? null,
        hostCode: answer.hostCode ?? null,
        message: String(answer.message ?? '').slice(0, 300),
      },
      lastAttemptAt: now(),
    };
    await push({ step: 'native-host-unavailable', code: answer.code, message: answer.message });
    return { ...(await configure({})), source: 'stored', hostError: answer };
  }
  const stored = await chrome.storage.local.get('bridge.secret');
  await chrome.storage.local.set({
    'bridge.secret': { text: answer.secret },
    'bridge.config': { port: answer.port, host: answer.host },
  });
  void stored;
  const configured = await configure({ port: answer.port, host: answer.host, secretText: answer.secret });
  // The host answered. Whether the daemon is listening is decided by the first
  // signed request, not by this.
  health = { ...health, hostError: null, lastAttemptAt: now() };
  await push({ step: 'native-host-config', port: answer.port });
  return { ...configured, source: 'native-host' };
}

/** The long-poll loop. Safe to call repeatedly; only one loop runs. */
export async function start() {
  if (running) return status();
  if (!secretBytes) await configure({});
  if (!secretBytes) throw new Error('cannot start the bridge without a secret');
  running = true;
  // An MV3 worker can be killed mid-poll; the alarm re-arms the loop. Created once:
  // Chrome persists alarms to disk, so re-creating it per poll means constant writes.
  await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }).catch(() => {});
  loopPromise = (async () => {
    let failures = 0;
    while (running) {
      try {
        await pollOnce();
        failures = 0;
        health = { state: 'ok', detail: null, lastOkAt: now(), lastAttemptAt: now(), hostError: health.hostError };
        // A pending fetch does not reset the worker's 30 s idle timer; an extension
        // API call does. This one is cheap and writes nothing.
        await chrome.runtime.getPlatformInfo().catch(() => {});
      } catch (err) {
        failures += 1;
        const message = String(err?.message ?? err);
        // The three failures a person can act on differently. A refused signature
        // is not a connectivity problem, and telling them to install Node again
        // would be useless advice.
        const state = /HTTP 40[13]/.test(message)
          ? 'unauthorized'
          : /fetch|ECONNREFUSED|Failed to fetch|network/i.test(message)
            ? 'unreachable'
            : 'unreachable';
        health = { ...health, state, detail: message.slice(0, 300), lastAttemptAt: now() };
        if (failures === 1 || failures % 10 === 0) {
          await push({ step: 'bridge-poll-failed', failures, message: String(err?.message ?? err) });
        }
        await sleep(Math.min(5000, config.retryMs * failures));
      }
    }
  })();
  await push({ step: 'bridge-started', ...status() });
  return status();
}

export function stop() {
  running = false;
  return status();
}

/** Called from the alarm: bring the loop back after a worker restart. */
export async function ensureRunning() {
  if (running) return status();
  // Prefer the host each time: it carries the *current* port and secret, so a
  // restarted daemon is picked up without the person reloading the extension.
  const configured = await configureFromHost().catch(() => configure({}));
  if (!configured.hasSecret && !secretBytes) return status();
  return start();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) ensureRunning().catch(() => {});
});
