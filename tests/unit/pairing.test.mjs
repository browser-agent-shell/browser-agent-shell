// Pairing contract: a single-use nonce, HMAC over method+path+body, and a proof
// the client checks before trusting a response. Hermetic: loopback only.
//
// The property that matters is not "the HMAC function works" - it is that a
// process which grabs the port learns nothing it can reuse: every nonce it sees
// is spent, every response to a rejected request carries no nonce and no proof,
// and a nonce from another daemon is worthless here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createBridge } from '../../daemon/bridge.mjs';
import * as pairing from '../../daemon/pairing.mjs';

const SECRET = 'pairing-test-secret';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-pairing-'));
let bridge;

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(pathname, bridge.url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function challenge() {
  const res = await request('/challenge');
  assert.equal(res.status, 200);
  return res.json;
}

/** Headers for a signed request. `hmac` can be overridden to test bad signatures. */
async function signHeaders(pathname, { method = 'GET', body = '', nonce, ts, hmac } = {}) {
  const usedNonce = nonce ?? (await challenge()).nonce;
  const signed = pairing.signRequest({ nonce: usedNonce, ts, method, path: pathname.split('?')[0], body });
  return {
    'x-cas-nonce': signed.nonce,
    'x-cas-ts': String(signed.ts),
    'x-cas-hmac': hmac ?? signed.hmac,
  };
}

before(async () => {
  process.env.CAS_AUDIT_PATH = path.join(tmpDir, 'audit.jsonl');
  bridge = await createBridge({ secret: SECRET, port: 0, jobTimeoutMs: 250 });
});

after(async () => {
  await bridge?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('health is public, unsigned and carries no proof', async () => {
  const res = await request('/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.startedAt, 'number');
  assert.equal(typeof res.json.version, 'string');
  assert.equal(res.headers['x-cas-proof'], undefined);
});

test('two concurrent /challenge calls give different nonces', async () => {
  const issued = await Promise.all(Array.from({ length: 8 }, () => challenge()));
  const nonces = new Set(issued.map((entry) => entry.nonce));
  assert.equal(nonces.size, 8, 'every challenge must mint a fresh nonce');
  for (const entry of issued) {
    assert.match(entry.nonce, /^[0-9a-f]{32}$/);
    assert.ok(entry.expiresInMs > 0);
  }
});

test('a signed request succeeds and the proof is verifiable client-side', async () => {
  const nonce = (await challenge()).nonce;
  const headers = await signHeaders('/jobs?wait=0', { nonce });
  const res = await request('/jobs?wait=0', { headers });
  assert.equal(res.status, 204);

  const proof = res.headers['x-cas-proof'];
  assert.match(proof, /^[0-9a-f]{64}$/);
  assert.equal(pairing.verifyProof(nonce, proof), true);
  // Flip the last hex digit to a different one (replacing it with a fixed '0' was a
  // no-op one run in sixteen).
  const tampered = `${proof.slice(0, -1)}${proof.endsWith('0') ? '1' : '0'}`;
  assert.equal(pairing.verifyProof(nonce, tampered), false);
  assert.equal(pairing.verifyProof('another-nonce', proof), false);
});

test('nonce is single-use: replaying the same headers is 403', async () => {
  const headers = await signHeaders('/jobs?wait=0');
  assert.equal((await request('/jobs?wait=0', { headers })).status, 204);
  const replay = await request('/jobs?wait=0', { headers });
  assert.equal(replay.status, 403);
  assert.equal(replay.json.code, 'UNAUTHORIZED');
  assert.equal(replay.headers['x-cas-proof'], undefined);
});

test('a bad hmac is 403', async () => {
  const headers = await signHeaders('/jobs?wait=0', { hmac: 'deadbeef'.repeat(8) });
  const res = await request('/jobs?wait=0', { headers });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, 'UNAUTHORIZED');
});

test('a stale or future x-cas-ts is 403', async () => {
  const stale = await request('/jobs?wait=0', {
    headers: await signHeaders('/jobs?wait=0', { ts: Date.now() - 6000 }),
  });
  assert.equal(stale.status, 403);
  assert.match(stale.json.message, /±5000 ms/);

  const future = await request('/jobs?wait=0', {
    headers: await signHeaders('/jobs?wait=0', { ts: Date.now() + 6000 }),
  });
  assert.equal(future.status, 403);
});

test('the signature binds the body: a swapped body is 403', async () => {
  const signedBody = JSON.stringify({ tool: 'tabs_list', args: {} });
  const otherBody = JSON.stringify({ tool: 'tabs_close', args: { tabId: 1 } });
  const headers = await signHeaders('/call', { method: 'POST', body: signedBody });
  const res = await request('/call', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: otherBody,
  });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, 'UNAUTHORIZED');
});

test('a failed signature burns the nonce: retrying the same nonce correctly is 403', async () => {
  const nonce = (await challenge()).nonce;
  const bad = await request('/jobs?wait=0', {
    headers: await signHeaders('/jobs?wait=0', { nonce, hmac: 'ab'.repeat(32) }),
  });
  assert.equal(bad.status, 403);

  const retry = await request('/jobs?wait=0', { headers: await signHeaders('/jobs?wait=0', { nonce }) });
  assert.equal(retry.status, 403, 'single use means single use, even after a failed attempt');
});

test('a nonce this daemon never issued is 403 (no cross-daemon reuse)', async () => {
  const other = pairing.createChallengeStore();
  const foreign = other.issue().nonce;
  const headers = await signHeaders('/jobs?wait=0', { nonce: foreign });
  const res = await request('/jobs?wait=0', { headers });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, 'UNAUTHORIZED');
});

test('a rejected request teaches an attacker nothing reusable', async () => {
  const res = await request('/health', { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403, 'origin gate answers 403, not 401');
  assert.equal(res.json.code, 'FORBIDDEN_ORIGIN');
  assert.equal(res.headers['x-cas-proof'], undefined, 'no proof without credentials');
  assert.equal(Object.hasOwn(res.json, 'nonce'), false);
  assert.equal(Object.hasOwn(res.json, 'proof'), false);
  assert.equal(Object.hasOwn(res.json, 'hmac'), false);
  assert.doesNotMatch(res.text, /[0-9a-f]{32}/, 'the body must not leak a nonce-shaped value');
  // And the same attacker without an Origin header still gets no free nonce:
  const unsigned = await request('/jobs?wait=0');
  assert.equal(unsigned.status, 403);
  assert.equal(unsigned.json.code, 'UNAUTHORIZED');
});

test('challenge store: expiry and single use are enforced with a fake clock', () => {
  let now = 1_000_000;
  const store = pairing.createChallengeStore({ ttlMs: 100, now: () => now });
  const first = store.issue();
  assert.equal(first.expiresInMs, 100);

  now += 101;
  const expired = store.verify({
    nonce: first.nonce,
    ts: now,
    hmac: 'x',
    method: 'GET',
    path: '/jobs',
    bodyHash: pairing.sha256Hex(''),
  });
  assert.equal(expired.ok, false);
  assert.match(expired.message, /expired|already used/i);

  now += 1;
  const fresh = store.issue();
  const bodyHash = pairing.sha256Hex('');
  const good = store.verify({
    nonce: fresh.nonce,
    ts: now,
    hmac: pairing.hmacHex(pairing.signaturePayload({ nonce: fresh.nonce, ts: now, method: 'GET', path: '/jobs', bodyHash })),
    method: 'GET',
    path: '/jobs',
    bodyHash,
  });
  assert.equal(good.ok, true);

  const replay = store.verify({
    nonce: fresh.nonce,
    ts: now,
    hmac: pairing.hmacHex(pairing.signaturePayload({ nonce: fresh.nonce, ts: now, method: 'GET', path: '/jobs', bodyHash })),
    method: 'GET',
    path: '/jobs',
    bodyHash,
  });
  assert.equal(replay.ok, false);
});
