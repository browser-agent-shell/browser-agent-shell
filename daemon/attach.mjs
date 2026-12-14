// Attach to a daemon that is already running, instead of starting a second one.
//
// The problem this solves, measured: an MCP client that spawns
// `daemon/mcp/server.mjs` while the extension's daemon is up dies immediately with
//
//     Error: listen EADDRINUSE: address already in use 127.0.0.1:8899
//     exit code 1
//
// which makes the tool unusable in exactly the setup every user has: the native host
// has already started a daemon, and now Claude Code or Codex wants its own MCP
// server. Two processes cannot both own the bridge, and the bridge is the one thing
// the extension polls, so the second one has to be a client of the first.
//
// So this speaks the same signed HTTP the daemon verifies, using the secret from the
// session file that the native host already provisioned. No new port, no second
// queue, no second idea of which tab the agent is on.

import crypto from 'node:crypto';
import fs from 'node:fs';

const sha256Hex = (text) => crypto.createHash('sha256').update(text ?? '').digest('hex');

function hmacHex(secret, message) {
  return crypto.createHmac('sha256', secret).update(String(message)).digest('hex');
}

/** The string both sides sign, matching daemon/pairing.mjs. */
function signaturePayload({ nonce, ts, method, path, bodyHash }) {
  return `${nonce}.${ts}.${String(method).toUpperCase()}.${path}.${bodyHash}`;
}

/**
 * A bridge-shaped client for a daemon this process did not start.
 *
 * Shaped like the local bridge object on purpose: `callTool({tool, args})` resolving
 * to `{ok: true, result}` or `{ok: false, code, message}`. Everything upstream, the
 * MCP server included, cannot tell the difference, which is what makes it possible to
 * drop in without a second code path in the protocol layer.
 */
// Longer than the longest execution budget the daemon gives any tool (a two-minute
// download plus a confirmation), so the daemon's own RESULT_TIMEOUT always wins.
function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export const ATTACH_CALL_TIMEOUT_MS = 300_000;

export function createAttachedBridge({ port, host = '127.0.0.1', secret, version = null, timeoutMs = ATTACH_CALL_TIMEOUT_MS, clientId = null } = {}) {
  if (!secret) throw new Error('createAttachedBridge needs the daemon secret');
  const base = `http://${host}:${port}`;

  async function signedFetch(method, pathname, body, { signal, stage = {} } = {}) {
    const challenge = await fetch(`${base}/challenge`, { signal: AbortSignal.timeout(10000) });
    if (!challenge.ok) throw new Error(`challenge failed: HTTP ${challenge.status}`);
    const { nonce } = await challenge.json();
    if (!nonce) throw new Error('challenge returned no nonce');
    // The daemon proves it holds the secret before anything signed leaves this
    // process: a process squatting on the port would otherwise receive the call,
    // page_auth's password included.
    const claimed = challenge.headers.get('x-cas-challenge-proof') ?? '';
    if (!safeEqual(claimed, hmacHex(secret, `${nonce}.challenge`))) {
      throw Object.assign(
        new Error(
          claimed
            ? `the process at ${base} could not prove it is the daemon`
            : `the daemon at ${base} sent no proof: it is either not this daemon or one started by a version ` +
                'before 0.1.0. Stop that daemon process and start the agent again',
        ),
        { code: 'BAD_PROOF' },
      );
    }

    const raw = body === undefined ? '' : JSON.stringify(body);
    const ts = Date.now();
    const bodyHash = sha256Hex(raw);
    const hmac = hmacHex(secret, signaturePayload({ nonce, ts, method, path: pathname, bodyHash }));

    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-cas-nonce': nonce,
        'x-cas-ts': String(ts),
        'x-cas-hmac': hmac,
      },
      body: method === 'GET' ? undefined : raw,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    stage.sent = true;
    // And the answer is the daemon's, not something injected in between.
    if (!safeEqual(res.headers.get('x-cas-proof') ?? '', hmacHex(secret, `${nonce}.ok`))) {
      throw Object.assign(new Error('the answer carried no valid proof'), { code: 'BAD_PROOF', afterSend: true });
    }
    const parsed = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(`${pathname} failed: HTTP ${res.status} ${parsed?.message ?? ''}`.trim());
    }
    return parsed;
  }

  return {
    /** Same contract as the local bridge's callTool. */
    async callTool({ tool, args = {}, signal, clientId: callerId = null } = {}) {
      // Network failures become tool errors with a code, never a thrown exception:
      // the MCP layer would otherwise report them as a bare -32603.
      const stage = { sent: false };
      let answer;
      try {
        stage.sent = false;
        answer = await signedFetch('POST', '/call', { tool, args, ...(callerId ?? clientId ? { clientId: callerId ?? clientId } : {}) }, { signal, stage });
      } catch (err) {
        if (err?.code === 'BAD_PROOF') {
          return {
            ok: false,
            code: 'BAD_PROOF',
            message: `${err.message}; nothing was sent${err.afterSend ? ' that can be trusted to have run' : ''}.`,
            mayHaveRun: Boolean(err.afterSend),
          };
        }
        if (signal?.aborted) {
          return { ok: false, code: 'ABORTED', message: 'The call was cancelled.' };
        }
        if (err?.name === 'TimeoutError') {
          return {
            ok: false,
            code: 'RESULT_TIMEOUT',
            message: `The daemon gave no answer within ${timeoutMs} ms. The action may still complete in the browser: check the page before retrying.`,
            mayHaveRun: true,
          };
        }
        return {
          ok: false,
          code: 'BRIDGE_UNREACHABLE',
          message: `Could not reach the daemon at ${base}: ${err?.message ?? err}`,
          // A failure before the request left this process cannot have run anything.
          mayHaveRun: stage.sent,
        };
      }
      if (!answer || typeof answer !== 'object') {
        return { ok: false, code: 'BAD_RESPONSE', message: 'the daemon returned no body' };
      }
      if (answer.ok === false) {
        return {
          ok: false,
          code: answer.code ?? 'ERROR',
          message: answer.message ?? 'the daemon refused',
          ...(answer.mayHaveRun !== undefined ? { mayHaveRun: answer.mayHaveRun } : {}),
          ...(answer.jobId ? { jobId: answer.jobId } : {}),
        };
      }
      return { ok: true, result: answer.result };
    },
    /** Present so callers can report what they are talking to. */
    status: () => ({ attached: true, url: base, port, version }),
    url: base,
    port,
    version,
    async close() {
      /* the daemon belongs to someone else; leaving is enough */
    },
  };
}

/**
 * The secret and port of a daemon that is already listening, or null.
 *
 * Reads the session file the native host hands to the extension, so both sides use
 * one credential that the person never typed.
 */
export function readAttachableSession({ sessionPath, isAlive } = {}) {
  if (!sessionPath) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(parsed?.port) || typeof parsed?.secret !== 'string') return null;
  if (typeof isAlive === 'function' && !isAlive(parsed)) return null;
  return parsed;
}
