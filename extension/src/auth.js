// The two browser surfaces that are not the page: HTTP auth, and permission prompts.
//
// Measured before either was built (tests/e2e/spike-auth.spec.mjs):
//
//   Fetch.enable { patterns, handleAuthRequests: true }  -> ok
//   Fetch.requestPaused / Fetch.authRequired             -> arrive, with scheme and realm
//   Fetch.continueWithAuth                               -> completes the load: the page
//                                                          showed "secret area", not a 401
//   Browser.grantPermissions                             -> 'wasn't found'   (tab session has
//   Browser.setPermission                               -> 'wasn't found'    no Browser domain)
//
// Two different answers, so two different shapes. Auth is a real tool. Permissions are a
// refusal that says why, because a tool that quietly does nothing is worse than one that
// says it cannot.

import { ERR, ShellError } from './const.js';

/** The permission names an agent may ask about. Closed list: no "anything you like". */
export const PERMISSIONS = Object.freeze([
  'geolocation',
  'notifications',
  'clipboard-read',
  'clipboard-write',
  'camera',
  'microphone',
  'midi',
  'background-sync',
]);

// ── HTTP basic auth ──────────────────────────────────────────────────────────

/** One auth attempt per tab, so a late challenge cannot resolve a finished call. */
const authRuns = new Map();

/**
 * Answer an HTTP auth challenge for one navigation.
 *
 * Fetch.enable intercepts requests, which is powerful and easy to get wrong: an
 * unhandled pause leaves the page stuck on its first request and looks exactly like a
 * broken network. So every paused request is continued, whether or not it carries a
 * challenge, and the whole thing is bounded by a deadline and disarmed in a finally.
 */
export async function armAuth(tabId, { username, password, origin, timeoutMs = 15000 }, sendCommand) {
  const run = {
    username,
    password,
    // The only origin these credentials are for. A redirect to another host, or a
    // proxy asking, gets CancelAuth: the password never leaves for a server the
    // caller did not name.
    origin,
    refused: null,
    challenged: null,
    answered: 0,
    continued: 0,
    errors: [],
    // Which Fetch events arrived, so a timeout can say what it did see instead of only
    // what it did not.
    seen: [],
    resolve: null,
    timer: null,
  };
  const outcome = new Promise((resolve) => { run.resolve = resolve; });
  authRuns.set(tabId, run);

  // Fetch.enable is awaited before the caller navigates. Without that ordering the
  // navigation can win the race and load behind an unanswered 401 - measured: the gate
  // failed with "No auth challenge arrived" while the interceptor was still arming.
  await sendCommand(tabId, 'Fetch.enable', {
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    handleAuthRequests: true,
  });
  // Page events are how the answer is confirmed: Chrome does not always emit
  // Fetch.authRequiredResponse, but it always navigates once the credentials work.
  await sendCommand(tabId, 'Page.enable').catch(() => {});

  run.timer = setTimeout(() => {
    run.timer = null;
    run.resolve({ timedOut: true, run });
  }, timeoutMs);

  const disarm = async () => {
    if (run.timer) clearTimeout(run.timer);
    authRuns.delete(tabId);
    // Always disarmed: Fetch holds every matching request, so leaving it on would leave
    // the person's page stuck on its next load.
    await sendCommand(tabId, 'Fetch.disable').catch(() => {});
  };

  return { run, outcome, disarm };
}

/** Normalise an origin for comparison: scheme, host and port, with default ports dropped. */
export function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Answer one challenge: credentials for the named origin, CancelAuth for anything else.
 * A second challenge after an answer means the server refused the credentials:
 * answering again would loop, and reporting success would be a lie.
 */
async function answerChallenge(tabId, run, params, sendCommand) {
  const challenge = params.authChallenge ?? {};
  const cancel = () =>
    sendCommand(tabId, 'Fetch.continueWithAuth', {
      requestId: params.requestId,
      authChallengeResponse: { response: 'CancelAuth' },
    }).catch(() => {});
  if (challenge.source === 'Proxy' || !sameOrigin(challenge.origin, run.origin)) {
    run.refused = { origin: challenge.origin ?? null, source: challenge.source ?? null };
    await cancel();
    if (run.timer) clearTimeout(run.timer);
    run.resolve({ state: 'other-origin', run });
    return;
  }
  if (run.answered > 0) {
    await cancel();
    if (run.timer) clearTimeout(run.timer);
    run.resolve({ state: 'rejected', run });
    return;
  }
  run.answered += 1;
  await sendCommand(tabId, 'Fetch.continueWithAuth', {
    requestId: params.requestId,
    authChallengeResponse: { response: 'ProvideCredentials', username: run.username, password: run.password },
  });
}

/** Wire Chrome's events. Called once from the worker. */
export function listen(chromeApi = chrome, sendCommand) {
  chromeApi.debugger.onEvent.addListener(async (source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const run = authRuns.get(tabId);
    if (!run) return;
    if (method.startsWith('Fetch.')) run.seen.push(method);

    try {
      if (method === 'Fetch.requestPaused') {
        run.continued += 1;
        await sendCommand(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
        return;
      }

      if (method === 'Fetch.authRequired') {
        run.challenged = {
          scheme: params.authChallenge?.scheme ?? null,
          realm: params.authChallenge?.realm ?? null,
          origin: params.authChallenge?.origin ?? null,
        };
        await answerChallenge(tabId, run, params, sendCommand);
        return;
      }

      if (method === 'Page.loadEventFired' || method === 'Page.frameNavigated') {
        // The page moved on after the challenge was answered: the credentials were taken.
        if (run.answered > 0 && run.resolve) {
          if (run.timer) clearTimeout(run.timer);
          run.resolve({ state: 'ok', run });
        }
        return;
      }

      if (method === 'Fetch.authRequiredResponse') {
        // Chrome reports whether the credentials were accepted, which is the only
        // trustworthy answer: a 401 can also come back as a normal response.
        const state = params.authChallengeResponse?.response ?? null;
        if (run.timer) clearTimeout(run.timer);
        run.resolve({ state, run });
      }
    } catch (err) {
      run.errors.push(String(err?.message ?? err));
    }
  });
}

// ── permissions ─────────────────────────────────────────────────────────────

/**
 * Why granting a permission is not something this build can do.
 *
 * Measured: Browser.grantPermissions and Browser.setPermission both answer "wasn't found"
 * on a session attached to a tab. There is no other CDP door to the permission system, and
 * the extension's own `permissions` API covers extension permissions, not site ones.
 */
export function permissionRefusal(name) {
  if (!PERMISSIONS.includes(name)) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `Unknown permission ${JSON.stringify(name)}. This build knows: ${PERMISSIONS.join(', ')}.`,
      { permission: name },
    );
  }
  return {
    ok: false,
    code: 'UNSUPPORTED',
    permission: name,
    message:
      'Chrome exposes no way for a debugger attached to a tab to grant a site permission: ' +
      'Browser.grantPermissions and Browser.setPermission are browser-level commands and answer ' +
      '"wasn\'t found" here (measured). The person has to allow it once in the page; after that the ' +
      'browser remembers it for that origin.',
  };
}
