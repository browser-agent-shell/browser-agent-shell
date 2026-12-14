// Loopback bridge between the MCP agent and the Chrome extension.
//
// Transport: plain HTTP on 127.0.0.1 (port AGENT_SHELL_PORT, default 8899), no
// TLS, no cloud. The extension cannot use SSE — `EventSource` does not exist in
// an MV3 service worker — so the daemon-to-extension direction is a long-poll
// (`GET /jobs?wait=20000`): same push semantics over plain fetch, and the
// worker can stop it at any time because it owns the request.
//
// Job flow:
//   MCP tools/call ─┐
//   POST /call ─────┴─► policy.evaluate ─► enqueue(job) ─┐
//                                                        │  GET /jobs?wait
//                                          extension ◄───┘  {id, tool, args}
//                                          extension ─────► POST /jobs/:id/result
//                                          waiting call resolves with the result
// A job has two deadlines, because "nobody picked it up" and "it is running and
// slow" call for opposite reactions from the agent:
//   - delivery: not picked up within jobTimeoutMs -> NOT_DELIVERED. The job is
//     removed from the queue, so it is guaranteed never to run: retrying is safe.
//   - execution: counted from delivery, sized to the tool and its arguments
//     (execBudgetMs) -> RESULT_TIMEOUT with mayHaveRun:true. The action may still
//     complete in the browser: retrying blindly can do it twice.
// The extension acknowledges a job when it starts running it (POST /jobs/:id/ack),
// so a RESULT_TIMEOUT also says whether the job is known to have started.
// A result that arrives after either deadline is accepted with accepted:false and
// only logged, never delivered to anyone.
//
// Security order matters and is tested:
//   1. Host must be 127.0.0.1 / localhost, and Origin (when present) must be
//      loopback — or an explicitly trusted extension origin. Anything else is
//      403 before any credential is looked at (DNS rebinding).
//   2. HMAC pairing on a single-use nonce (daemon/pairing.mjs). Failures are 403
//      with code UNAUTHORIZED, never 401, so a rejected request is always a
//      refusal and the two gates are distinguishable by code.
//   3. Success responses carry x-cas-proof.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getTool, isReadTool, validateArgs } from '../shared/mcp-tools.mjs';
import * as auditModule from './audit.mjs';
import { resolveUploadPaths } from './file-paths.mjs';
import * as pairing from './pairing.mjs';
import * as policyModule from './policy.mjs';

// Convenience re-exports: callers that hold a bridge should not need a second
// import just to hand the secret to the extension during pairing.
export { getSecret, setSecret } from './pairing.mjs';

export const DEFAULT_PORT = 8899;
export const JOB_TIMEOUT_MS = 30_000;
// How long the person has to answer a confirmation in the panel (sw.js requestConfirm).
export const CONFIRM_WAIT_MS = 30_000;
// Slack between the extension finishing and the daemon giving up on it.
export const RESULT_GRACE_MS = 5_000;
// Tools that may stop and wait for the person to confirm before acting.
const CONFIRMING_TOOLS = new Set(['page_click', 'page_type', 'page_batch', 'page_dialog', 'page_auth']);

/**
 * How long a delivered job may run before the daemon stops waiting for it. Sized
 * from the tool's own time arguments, so a tool the schema allows to run for two
 * minutes is not cut off at thirty seconds.
 */
export function execBudgetMs(tool, args = {}, base = JOB_TIMEOUT_MS) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  let ms = base;
  if (tool === 'page_wait_for') {
    // Network idle and the DOM condition each get timeoutMs.
    ms = Math.max(ms, 2 * n(args.timeoutMs ?? 10_000));
  } else if (n(args.timeoutMs)) {
    ms = Math.max(ms, n(args.timeoutMs));
  }
  if (tool === 'page_snapshot') ms += n(args.budgetMs);
  if (tool === 'page_drag' && Array.isArray(args.points)) ms += args.points.length * n(args.stepDelayMs ?? 9);
  if (tool === 'page_type' && args.perKey && typeof args.text === 'string') ms += args.text.length * 20;
  if (tool === 'page_batch') ms += base; // its own deadline is up to 30 s, plus one step's overrun
  if (CONFIRMING_TOOLS.has(tool)) ms += CONFIRM_WAIT_MS;
  return ms + RESULT_GRACE_MS;
}
export const MAX_POLL_MS = 25_000;
// Large enough for a page_screenshot result (base64 PNG can be tens of MB), small
// enough that a hostile loopback process cannot exhaust memory with one request.
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** A tool call's own arguments: far smaller than a result. */
export const CALL_BODY_BYTES = 1024 * 1024;

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function defaultPort() {
  const raw = Number(process.env.AGENT_SHELL_PORT ?? DEFAULT_PORT);
  return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : DEFAULT_PORT;
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Host header is loopback: 127.0.0.1, localhost, or [::1], any port. */
export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  let name;
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']');
    if (end < 0) return false;
    name = hostHeader.slice(0, end + 1);
  } else {
    name = hostHeader.split(':')[0];
  }
  const lower = name.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]';
}

function normalizeOrigin(origin) {
  return String(origin).trim().toLowerCase().replace(/\/+$/, '');
}

/** Origin header is absent, loopback http, or a trusted extension origin. */
export function isAllowedOrigin(originHeader, trustedOrigins = new Set()) {
  if (typeof originHeader !== 'string') return false;
  const origin = normalizeOrigin(originHeader);
  if (origin === '') return false;
  if (trustedOrigins.has(origin)) return true;
  const match = /^(https?):\/\/([^/]+)$/.exec(origin);
  if (!match) return false;
  if (match[1] !== 'http') return false; // the bridge is plain HTTP; https origins are not local
  return isLoopbackHost(match[2]);
}

function header(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error(`request body exceeds ${limit} bytes`), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, payload, extra = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function sendEmpty(res, status, extra = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'cache-control': 'no-store', ...extra });
  res.end();
}

function deny(res, status, code, message, extra = {}) {
  sendJson(res, status, { ok: false, code, message }, extra);
}

/**
 * Start the bridge. Resolves once listening.
 *
 * Options worth knowing:
 *   secret                  shared HMAC secret (defaults to pairing.getSecret())
 *   jobTimeoutMs            delivery deadline and the base of the execution
 *                           budget; 30 s in production, tests pass a few ms
 *   pollMaxMs               upper bound on GET /jobs?wait
 *   trustedExtensionOrigins extra Origin values accepted (chrome-extension://<id>)
 *   policy, audit           injectable for tests; default to the real modules
 */
export async function createBridge({
  port = defaultPort(),
  host = '127.0.0.1',
  secret,
  jobTimeoutMs = JOB_TIMEOUT_MS,
  pollMaxMs = MAX_POLL_MS,
  challengeTtlMs = pairing.NONCE_TTL_MS,
  trustedExtensionOrigins = [],
  policy = policyModule,
  audit = auditModule,
  version = readVersion(),
  logger = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (secret !== undefined) pairing.setSecret(secret);
  const challenges = pairing.createChallengeStore({ ttlMs: challengeTtlMs });
  const trustedOrigins = new Set(trustedExtensionOrigins.map(normalizeOrigin));
  const startedAt = Date.now();

  const stats = {
    jobsQueued: 0,
    jobsDelivered: 0,
    jobsCompleted: 0,
    jobsTimedOut: 0,
    jobsAborted: 0,
    lateResults: 0,
    refusals: 0,
    authFailures: 0,
    originRejections: 0,
  };

  /** @type {Map<string, any>} live jobs by id */
  const jobs = new Map();
  /** @type {any[]} enqueued jobs waiting for a poller */
  const queue = [];
  /** @type {any[]} long-polls waiting for a job */
  const pollers = [];

  function safeAudit(entry) {
    return Promise.resolve()
      .then(() => audit.record(entry))
      .catch((err) => {
        logger(`[bridge] audit write failed: ${err?.message ?? err}`);
        return null;
      });
  }

  function settle(job, outcome) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timer);
    jobs.delete(job.id);
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    job.resolve(outcome);
  }

  /**
   * Pausing drops queued action jobs: they have not run, and running them after
   * Resume would act on a page the person has since changed. Read jobs stay.
   */
  function dropQueuedActions(reason) {
    for (const job of [...queue]) {
      if (isReadTool(job.tool)) continue;
      settle(job, {
        ok: false,
        code: 'PAUSED',
        message: `Paused (${reason}) before this job ran. It never ran and was dropped; ask again after Resume.`,
        mayHaveRun: false,
        ms: Date.now() - job.enqueuedAt,
      });
    }
  }

  /** Apply a pause state from the panel or from the extension's poll. */
  function applyPause(want, reason) {
    const was = policy.isPaused();
    policy.setPaused(Boolean(want), { reason });
    if (want && !was) dropQueuedActions(reason);
    if (Boolean(want) !== was) logger(`[bridge] paused=${Boolean(want)} (${reason})`);
  }

  /** Hand a job to the extension: from now on the execution deadline applies. */
  function deliver(job, res, headers) {
    job.deliveredAt = Date.now();
    stats.jobsDelivered += 1;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (job.settled) return;
      stats.jobsTimedOut += 1;
      const ranMs = Date.now() - job.deliveredAt;
      const started = job.ackedAt ? 'it started running' : 'it was delivered (no start acknowledgement)';
      logger(`[bridge] job ${job.id} (${job.tool}) gave no result ${ranMs} ms after delivery`);
      settle(job, {
        ok: false,
        code: 'RESULT_TIMEOUT',
        message:
          `No result ${ranMs} ms after ${started}. The action may still complete in the browser: ` +
          'check the page (page_snapshot, tabs_list) before retrying, or it may happen twice.',
        mayHaveRun: true,
        started: Boolean(job.ackedAt),
        jobId: job.id,
        ms: Date.now() - job.enqueuedAt,
      });
    }, job.execMs);
    job.timer.unref?.();
    sendJson(
      res,
      200,
      { job: { id: job.id, tool: job.tool, args: job.args, clientId: job.clientId, execMs: job.execMs } },
      headers,
    );
  }

  function pump() {
    while (queue.length > 0 && pollers.length > 0) {
      const poller = pollers.shift();
      clearTimeout(poller.timer);
      poller.settled = true;
      // A poller whose socket died between enqueue and delivery must not swallow
      // the job; skip it and let the next live poller have it.
      if (poller.res.destroyed || poller.res.writableEnded) continue;
      deliver(queue.shift(), poller.res, poller.headers);
    }
  }

  /**
   * Queue a job and return { id, promise }. The id is useful for diagnostics and
   * tests; the extension learns it from GET /jobs.
   * `signal` aborts a job that nobody is waiting for any more (caller went away).
   */
  function enqueueJob(tool, args = {}, { timeoutMs = jobTimeoutMs, execMs = execBudgetMs(tool, args, jobTimeoutMs), signal, clientId = null } = {}) {
    const id = `j${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
    stats.jobsQueued += 1;
    let resolveJob;
    const promise = new Promise((resolve) => {
      resolveJob = resolve;
    });
    const job = {
      id,
      tool,
      args,
      clientId,
      enqueuedAt: Date.now(),
      deliveredAt: null,
      ackedAt: null,
      execMs,
      settled: false,
      resolve: resolveJob,
      timer: null,
    };
    jobs.set(id, job);
    queue.push(job);
    job.timer = setTimeout(() => {
      if (job.settled) return;
      stats.jobsTimedOut += 1;
      const ms = Date.now() - job.enqueuedAt;
      logger(`[bridge] job ${id} (${tool}) not picked up within ${ms} ms`);
      settle(job, {
        ok: false,
        code: 'NOT_DELIVERED',
        message:
          `The extension did not pick the job up within ${timeoutMs} ms, so it never ran and is safe ` +
          'to retry. Is Chrome open with the extension connected?',
        mayHaveRun: false,
        ms,
      });
    }, timeoutMs);
    job.timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        stats.jobsAborted += 1;
        settle(job, { ok: false, code: 'ABORTED', message: 'The caller went away before the job ran.', ms: 0 });
        return { id, promise };
      }
      signal.addEventListener(
        'abort',
        () => {
          if (job.deliveredAt || job.settled) return; // already running: let it report
          stats.jobsAborted += 1;
          logger(`[bridge] job ${id} (${tool}) cancelled before delivery: caller went away`);
          settle(job, {
            ok: false,
            code: 'ABORTED',
            message: 'The caller went away before the job ran.',
            ms: Date.now() - job.enqueuedAt,
          });
        },
        { once: true },
      );
    }

    pump();
    return { id, promise };
  }

  /** Queue a job and resolve with the extension's result. */
  function enqueue(tool, args = {}, options = {}) {
    return enqueueJob(tool, args, options).promise;
  }

  /**
   * The one entry point both MCP tools/call and POST /call use: validate, apply
   * policy, queue, audit. Never throws for an expected refusal.
   */
  async function callTool({ tool, args = {}, signal, clientId = null } = {}) {
    const started = Date.now();
    if (typeof tool !== 'string' || tool.length === 0) {
      return { ok: false, code: 'BAD_ARGS', message: 'tool must be a non-empty string.' };
    }
    if (!getTool(tool)) {
      stats.refusals += 1;
      await safeAudit({ tool, args, clientId, outcome: 'refused', code: 'UNKNOWN_TOOL', ms: Date.now() - started });
      return { ok: false, code: 'UNKNOWN_TOOL', message: `Unknown tool "${tool}".` };
    }
    const validation = validateArgs(tool, args);
    if (!validation.ok) {
      stats.refusals += 1;
      await safeAudit({ tool, args, clientId, outcome: 'refused', code: 'BAD_ARGS', ms: Date.now() - started });
      return { ok: false, code: 'BAD_ARGS', message: `Invalid arguments for ${tool}: ${validation.errors.join('; ')}` };
    }
    const verdict = policy.evaluate({ tool, args });
    if (!verdict.allow) {
      stats.refusals += 1;
      await safeAudit({ tool, args, clientId, outcome: 'refused', code: verdict.code, ms: Date.now() - started });
      return { ok: false, code: verdict.code, message: verdict.message };
    }

    // Symlinks are followed here, so the extension's deny list judges the file the
    // page would actually read.
    const real = await resolveUploadPaths(tool, args);
    if (!real.ok) {
      stats.refusals += 1;
      await safeAudit({ tool, args, clientId, outcome: 'refused', code: real.code, ms: Date.now() - started });
      return { ok: false, code: real.code, message: real.message };
    }
    args = real.args;

    const queued = enqueueJob(tool, args, { signal, clientId });
    const outcome = await queued.promise;
    const ms = Date.now() - started;
    if (outcome.ok) {
      await safeAudit({ tool, args, clientId, jobId: queued.id, outcome: 'ok', ms });
    } else {
      await safeAudit({ tool, args, clientId, jobId: queued.id, outcome: audit.outcomeForCode(outcome.code), code: outcome.code, ms });
    }
    return outcome;
  }

  function authenticate({ req, method, pathname, body }) {
    const nonce = header(req, 'x-cas-nonce');
    const ts = Number(header(req, 'x-cas-ts'));
    const mac = header(req, 'x-cas-hmac');
    if (!nonce || !mac || !Number.isFinite(ts)) {
      stats.authFailures += 1;
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Missing pairing headers: x-cas-nonce, x-cas-ts, x-cas-hmac are all required.',
      };
    }
    const result = challenges.verify({
      nonce,
      ts,
      hmac: mac,
      method,
      path: pathname,
      bodyHash: pairing.sha256Hex(body),
    });
    if (!result.ok) stats.authFailures += 1;
    return result;
  }

  async function handleCall(req, res, body, proofHeaders) {
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      return deny(res, 400, 'BAD_JSON', 'Request body is not JSON.', proofHeaders);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return deny(res, 400, 'BAD_ARGS', 'Body must be an object {tool, args}.', proofHeaders);
    }

    // If the caller disappears before the job is delivered, the job must not run.
    const abort = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) abort.abort();
    });

    const outcome = await callTool({
      tool: payload.tool,
      args: payload.args ?? {},
      signal: abort.signal,
      clientId: typeof payload.clientId === 'string' ? payload.clientId.slice(0, 64) : null,
    });
    finished = true;
    if (outcome.ok) return sendJson(res, 200, { ok: true, result: outcome.result }, proofHeaders);
    return sendJson(
      res,
      200,
      {
        ok: false,
        code: outcome.code,
        message: outcome.message,
        ...(outcome.mayHaveRun !== undefined ? { mayHaveRun: outcome.mayHaveRun } : {}),
        ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
      },
      proofHeaders,
    );
  }

  function handlePoll(res, url, proofHeaders) {
    const raw = Number(url.searchParams.get('wait') ?? 0);
    const wait = Number.isFinite(raw) ? Math.max(0, Math.min(Math.floor(raw), pollMaxMs)) : 0;

    const job = queue.shift();
    if (job) return deliver(job, res, proofHeaders);
    if (wait === 0) return sendEmpty(res, 204, proofHeaders);

    const poller = { res, headers: proofHeaders, timer: null, settled: false };
    poller.timer = setTimeout(() => {
      if (poller.settled) return;
      poller.settled = true;
      const index = pollers.indexOf(poller);
      if (index >= 0) pollers.splice(index, 1);
      sendEmpty(res, 204, proofHeaders);
    }, wait);
    poller.timer.unref?.();
    pollers.push(poller);
    res.on('close', () => {
      if (poller.settled) return;
      poller.settled = true;
      clearTimeout(poller.timer);
      const index = pollers.indexOf(poller);
      if (index >= 0) pollers.splice(index, 1);
    });
    return undefined;
  }

  /** The extension started running a delivered job. */
  function handleAck(res, id, proofHeaders) {
    const job = jobs.get(id);
    if (!job || !job.deliveredAt) {
      return sendJson(res, 200, { ok: true, accepted: false, reason: 'unknown-or-expired' }, proofHeaders);
    }
    job.ackedAt = Date.now();
    return sendJson(res, 200, { ok: true, accepted: true, id }, proofHeaders);
  }

  async function handleResult(res, id, body, proofHeaders) {
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      return deny(res, 400, 'BAD_JSON', 'Result body is not JSON.', proofHeaders);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return deny(res, 400, 'BAD_ARGS', 'Result body must be an object {ok, result, code, message}.', proofHeaders);
    }

    const job = jobs.get(id);
    if (!job) {
      stats.lateResults += 1;
      logger(`[bridge] ignoring result for job ${id}: timed out or unknown (late results are never delivered)`);
      return sendJson(res, 200, { ok: true, accepted: false, reason: 'unknown-or-expired' }, proofHeaders);
    }

    stats.jobsCompleted += 1;
    const ms = Date.now() - job.enqueuedAt;
    if (payload.ok === false) {
      settle(job, {
        ok: false,
        code: typeof payload.code === 'string' && payload.code ? payload.code : 'ERROR',
        message: typeof payload.message === 'string' && payload.message ? payload.message : 'The extension reported a failure.',
        ms,
      });
    } else {
      settle(job, { ok: true, result: payload.result ?? null, ms });
    }
    return sendJson(res, 200, { ok: true, accepted: true, id }, proofHeaders);
  }

  async function handle(req, res) {
    // Gate 1: DNS-rebinding defence, before any credential is read.
    if (!isLoopbackHost(header(req, 'host'))) {
      stats.originRejections += 1;
      return deny(res, 403, 'FORBIDDEN_HOST', 'Host header must be 127.0.0.1 or localhost.');
    }
    const origin = header(req, 'origin');
    if (origin !== undefined && !isAllowedOrigin(origin, trustedOrigins)) {
      stats.originRejections += 1;
      return deny(res, 403, 'FORBIDDEN_ORIGIN', 'Origin must be absent, loopback, or the trusted extension.');
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    // Truly public: liveness and the nonce itself.
    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, startedAt, version });
    }
    if (method === 'GET' && pathname === '/challenge') {
      const issued = challenges.issue();
      if (!issued) {
        // Full: refuse rather than push out a nonce a real client is about to use.
        // Open nonces expire within the TTL, so this clears itself.
        return deny(res, 429, 'TOO_MANY_CHALLENGES', 'Too many open challenges; retry shortly.');
      }
      // Proof that this daemon holds the secret, checked by a client before it sends
      // a signed body: a process squatting on the port learns nothing from the call.
      return sendJson(res, 200, issued, { 'x-cas-challenge-proof': pairing.hmacHex(`${issued.nonce}.challenge`) });
    }

    // Headers and a live nonce are checked before the body is read, so an
    // unauthenticated request cannot make the daemon buffer megabytes.
    const presented = header(req, 'x-cas-nonce');
    if (!presented || !header(req, 'x-cas-hmac') || !Number.isFinite(Number(header(req, 'x-cas-ts'))) || !challenges.has(presented)) {
      stats.authFailures += 1;
      return deny(res, 403, 'UNAUTHORIZED', 'Missing pairing headers or an unknown nonce.');
    }

    let body = Buffer.alloc(0);
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        // A call is small; only a job result (a screenshot, a PDF) is large.
        body = await readBody(req, pathname === '/call' ? CALL_BODY_BYTES : MAX_BODY_BYTES);
      } catch (err) {
        const code = err?.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'BODY_READ_FAILED';
        return deny(res, code === 'BODY_TOO_LARGE' ? 413 : 400, code, `Could not read request body: ${err?.message ?? err}`);
      }
    }

    // Gate 2: pairing. 403 with UNAUTHORIZED (never 401) so the two gates stay
    // distinguishable and a rejected request is always a refusal.
    const auth = authenticate({ req, method, pathname, body });
    if (!auth.ok) {
      return deny(res, 403, auth.code, auth.message);
    }
    const proofHeaders = { 'x-cas-proof': pairing.proofFor(auth.nonce) };

    // Kill switch, driven by the extension's Pause button. Signed like every
    // other call: a local process must not be able to unpause the daemon.
    if (method === 'POST' && pathname === '/control/pause') {
      let want = true;
      try {
        want = body.length ? JSON.parse(body.toString('utf8')).paused !== false : true;
      } catch {
        return deny(res, 400, 'BAD_BODY', 'Body must be JSON.', proofHeaders);
      }
      applyPause(want, 'panel');
      return sendJson(res, 200, { ok: true, paused: policy.isPaused() }, proofHeaders);
    }

    if (method === 'POST' && pathname === '/call') {
      return handleCall(req, res, body, proofHeaders);
    }
    if (method === 'GET' && pathname === '/jobs') {
      // Every poll carries the extension's pause state, so a daemon that restarted
      // (and forgot a pause) learns it on the next poll instead of never.
      const flag = req.headers['x-cas-paused'];
      if (flag === '1' || flag === '0') applyPause(flag === '1', 'extension');
      return handlePoll(res, url, proofHeaders);
    }
    const resultMatch = /^\/jobs\/([A-Za-z0-9_-]{1,128})\/result$/.exec(pathname);
    if (method === 'POST' && resultMatch) {
      return handleResult(res, resultMatch[1], body, proofHeaders);
    }
    const ackMatch = /^\/jobs\/([A-Za-z0-9_-]{1,128})\/ack$/.exec(pathname);
    if (method === 'POST' && ackMatch) {
      return handleAck(res, ackMatch[1], proofHeaders);
    }

    const knownPath =
      pathname === '/call' ||
      pathname === '/jobs' ||
      pathname === '/control/pause' ||
      pathname === '/challenge' ||
      pathname === '/health' ||
      Boolean(resultMatch) ||
      Boolean(ackMatch);
    if (knownPath) {
      return deny(res, 405, 'METHOD_NOT_ALLOWED', `${method} is not allowed on ${pathname}.`, proofHeaders);
    }
    return deny(res, 404, 'NOT_FOUND', `No route for ${method} ${pathname}.`, proofHeaders);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      logger(`[bridge] internal error: ${err?.stack ?? err}`);
      if (!res.headersSent) deny(res, 500, 'INTERNAL', 'The daemon failed to handle this request.');
      else if (!res.writableEnded) res.end();
    });
  });
  // Long-polls are shorter than these defaults, but be explicit: the daemon must
  // never drop a healthy poll because of a generic HTTP timeout.
  // POST /call waits for the whole job, so the bound is the longest execution
  // budget any tool can have (a two-minute download, plus confirmation).
  server.requestTimeout = Math.max(jobTimeoutMs + execBudgetMs('page_download', { timeoutMs: 120_000 }, jobTimeoutMs), pollMaxMs) + 10_000;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;

  async function close() {
    for (const job of [...jobs.values()]) {
      settle(job, { ok: false, code: 'ABORTED', message: 'The daemon stopped before the result arrived.', ms: Date.now() - job.enqueuedAt });
    }
    queue.length = 0;
    for (const poller of pollers.splice(0)) {
      clearTimeout(poller.timer);
      poller.settled = true;
      sendEmpty(poller.res, 204);
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    startedAt,
    version,
    jobTimeoutMs,
    pollMaxMs,
    stats,
    enqueue,
    enqueueJob,
    callTool,
    close,
    challenges,
    policy,
    audit,
  };
}
