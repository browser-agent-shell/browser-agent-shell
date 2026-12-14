// Pairing: HMAC-SHA256 over a single-use nonce, so no bearer token ever lives in
// the browser.
//
// Why not a token: a token stored in the extension can be read by anything that
// can read extension storage, and it works forever. A nonce that this daemon
// issued, that is used once and expires, is worth nothing once spent — an
// attacker who grabs the port learns no reusable secret (README §4.3).
//
// Wire contract (the extension implements the client side):
//   1. GET /challenge                     → { nonce, expiresInMs }
//   2. every request carries x-cas-nonce, x-cas-ts (ms epoch), x-cas-hmac where
//        hmac = HMAC-SHA256(secret, `${nonce}.${ts}.${METHOD}.${path}.${sha256(body)}`)
//      in hex. `path` is the URL pathname only, query string excluded; `body` is
//      the raw request body bytes (empty for GET). METHOD is uppercase.
//   3. a successful response carries x-cas-proof =
//        HMAC-SHA256(secret, `${nonce}.ok`) hex
//      and the client verifies it before trusting the body.
//   4. ts must be within ±5000 ms of this daemon's clock.
//
// The secret comes from CAS_BRIDGE_SECRET, else 32 random bytes at startup and
// never written to disk on this side. In production the extension gets it from
// the native messaging host; tests inject it into chrome.storage.local under
// `bridge.secret` and call setSecret() here.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Clock skew tolerated on x-cas-ts. */
export const TS_WINDOW_MS = 5000;
/** How long an issued nonce stays usable if it is never presented. */
export const NONCE_TTL_MS = 60_000;
/** Cap on outstanding nonces; the oldest is dropped first. */
export const MAX_OPEN_NONCES = 256;

function secretFromEnv() {
  const fromEnv = process.env.CAS_BRIDGE_SECRET;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : crypto.randomBytes(32).toString('hex');
}

let secret = secretFromEnv();

/** The shared secret. Never log this. */
export function getSecret() {
  return secret;
}

/**
 * Make the secret stable across daemon restarts by keeping it in a 0600 file.
 *
 * Why this is needed now that the native host exists: the host answers "here is
 * the secret" from a file, so a secret that changes every run would be wrong the
 * moment the daemon restarts — the extension would come back with yesterday's
 * value. Tests never call this; it is wired in `run.mjs` only when
 * CAS_BRIDGE_SECRET is unset, which keeps the test suite off the home directory.
 *
 * Returns the secret it adopted, and whether it was created now.
 */
export function adoptPersistentSecret({ home = os.homedir() } = {}) {
  if (isEnvSecret()) return { secret, source: 'env', created: false };
  const dir = path.join(home, '.browser-agent-shell');
  const file = path.join(dir, 'secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) {
      secret = existing;
      return { secret, source: 'file', created: false };
    }
  } catch {
    /* first run */
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, `${generated}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* ignore */
  }
  secret = generated;
  return { secret, source: 'file', created: true };
}

/** Replace the secret (tests, and the native host handing it over at startup). */
export function setSecret(next) {
  if (typeof next !== 'string' || next.length === 0) {
    throw new TypeError('bridge secret must be a non-empty string');
  }
  secret = next;
  return secret;
}

/** True when the secret came from the environment rather than random bytes. */
export function isEnvSecret() {
  return typeof process.env.CAS_BRIDGE_SECRET === 'string' && process.env.CAS_BRIDGE_SECRET.length > 0;
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data ?? '').digest('hex');
}

/** HMAC of an arbitrary message under the current secret, hex encoded. */
export function hmacHex(message) {
  return crypto.createHmac('sha256', secret).update(String(message)).digest('hex');
}

/** The exact string both sides sign. */
export function signaturePayload({ nonce, ts, method, path, bodyHash }) {
  return `${nonce}.${ts}.${String(method).toUpperCase()}.${path}.${bodyHash}`;
}

/**
 * Sign one request. Used by the extension (and by tests); the daemon only
 * verifies, it never sends signed requests.
 */
export function signRequest({ nonce, ts = Date.now(), method = 'GET', path = '/', body = '' } = {}) {
  if (typeof nonce !== 'string' || !nonce) throw new TypeError('signRequest needs a nonce');
  const bodyHash = sha256Hex(body);
  return {
    nonce,
    ts,
    bodyHash,
    hmac: hmacHex(signaturePayload({ nonce, ts, method, path, bodyHash })),
  };
}

/** The proof a client checks before reading a response body. */
export function proofFor(nonce) {
  return hmacHex(`${nonce}.ok`);
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Constant-time check of x-cas-proof. */
export function verifyProof(nonce, proof) {
  return safeEqualHex(proof, proofFor(nonce));
}

/**
 * Nonce store. Single-use means the nonce is removed on the first presentation,
 * whether or not the signature then checks out — a failed attempt must not leave
 * a reusable handle behind.
 */
export function createChallengeStore({ ttlMs = NONCE_TTL_MS, now = () => Date.now(), maxOpen = MAX_OPEN_NONCES } = {}) {
  const open = new Map();

  function prune(at = now()) {
    for (const [nonce, issuedAt] of open) {
      if (at - issuedAt >= ttlMs) open.delete(nonce);
    }
  }

  return {
    ttlMs,
    /** Issue a nonce. Collisions are impossible in practice; loop anyway. */
    issue() {
      prune();
      let nonce;
      do {
        nonce = crypto.randomBytes(16).toString('hex');
      } while (open.has(nonce));
      // Full means refuse, never evict: evicting let a flood of challenges push out
      // the nonce a real client had just been given.
      if (open.size >= maxOpen) return null;
      open.set(nonce, now());
      return { nonce, expiresInMs: ttlMs };
    },
    /**
     * Verify one signed request. Returns { ok:true, nonce } or
     * { ok:false, code:'UNAUTHORIZED', message }.
     */
    verify({ nonce, ts, hmac, method, path, bodyHash }) {
      const at = now();
      if (typeof nonce !== 'string' || nonce.length === 0) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Missing x-cas-nonce.' };
      }
      const issuedAt = open.get(nonce);
      if (issuedAt === undefined) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Unknown or already used nonce.' };
      }
      open.delete(nonce);
      if (at - issuedAt >= ttlMs) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Nonce expired.' };
      }
      if (!Number.isFinite(ts) || Math.abs(at - ts) > TS_WINDOW_MS) {
        return { ok: false, code: 'UNAUTHORIZED', message: `x-cas-ts must be within ±${TS_WINDOW_MS} ms of the daemon clock.` };
      }
      if (typeof bodyHash !== 'string' || bodyHash.length === 0) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Missing body hash.' };
      }
      const expected = hmacHex(signaturePayload({ nonce, ts, method, path, bodyHash }));
      if (!safeEqualHex(hmac, expected)) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Bad signature.' };
      }
      return { ok: true, nonce };
    },
    size() {
      return open.size;
    },
    /** True while a nonce is open and unexpired; does not consume it. */
    has(nonce) {
      const issuedAt = open.get(nonce);
      return issuedAt !== undefined && now() - issuedAt < ttlMs;
    },
  };
}
