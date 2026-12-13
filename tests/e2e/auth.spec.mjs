// G-Auth - the challenge no click can reach.
//
// Measured in the phase-20 spike: Fetch.enable needs handleAuthRequests: true, or the
// challenge is never reported and the page silently sits behind a 401. With it,
// Fetch.authRequired arrives with scheme and realm, and continueWithAuth completes the load
// (the page showed "secret area" instead of an empty document).
//
// Claims:
//   1. correct credentials load the protected page;
//   2. wrong credentials are reported as rejected, not as a silent empty page;
//   3. a page with no challenge says so after its deadline, and leaves Fetch off - a page
//      that never touched auth must still load normally afterwards;
//   4. no credential reaches the audit log.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchWithExtension, swCall } from './_harness.mjs';

const GOOD = 'Basic ' + Buffer.from('alice:s3cret').toString('base64');

test('G-Auth: answers the challenge, and never leaves the page held', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/secret')) {
      if ((req.headers.authorization ?? '') !== GOOD) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="staging"' });
        res.end('auth required');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>staging</title><h1>secret area</h1><p>only for us</p>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>open page</title><h1>open</h1>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await new Promise((r) => server.close(r));
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(origin + '/open');
  const tabId = await env.sw.evaluate(async (o) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(o))?.id ?? null;
  }, origin);
  await swCall(env.sw, 'grant', origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // 1. The right credentials open it.
  const ok = await swCall(env.sw, 'pageAuth', {
    tabId,
    url: origin + '/secret',
    username: 'alice',
    password: 's3cret',
    timeoutMs: 12000,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.realm, 'staging', 'the realm is reported');
  assert.equal(ok.scheme, 'basic');
  assert.ok(ok.answered >= 1, 'at least one challenge was answered');

  const body = await page.evaluate(() => ({
    h1: document.querySelector('h1')?.textContent ?? null,
    title: document.title,
  }));
  assert.equal(body.h1, 'secret area', 'the protected page rendered');
  assert.equal(body.title, 'staging');

  // 2. Wrong credentials: a refusal that names the realm, not an empty page reported ok.
  await assert.rejects(
    () => swCall(env.sw, 'pageAuth', {
      tabId,
      url: origin + '/secret',
      username: 'alice',
      password: 'wrong',
      timeoutMs: 12000,
    }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /reject|credential/i, `says the credentials failed: ${message}`);
      return true;
    },
  );

  // 3. No challenge at all: refused after its deadline, and the page still loads after.
  const startedAt = Date.now();
  await assert.rejects(
    () => swCall(env.sw, 'pageAuth', { tabId, url: origin + '/open', username: 'a', password: 'b', timeoutMs: 2500 }),
    /no auth challenge|did not need/i,
  );
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 2000, `waited for its deadline, ${waited}ms`);

  // The important half of that: Fetch was disabled, so a plain navigation still works.
  await swCall(env.sw, 'pageNavigate', { tabId, url: origin + '/open' });
  const after = await page.evaluate(() => document.querySelector('h1')?.textContent ?? null);
  assert.equal(after, 'open', 'an ordinary page still loads after the auth attempt, so Fetch was disarmed');

  // 4. No credential in the action log. The daemon's audit log keeps only a hash of the
  // arguments (daemon/audit.mjs), so the extension's own log is the place a password could
  // realistically leak - and it must not.
  const entries = await swCall(env.sw, 'log');
  const text = JSON.stringify(entries);
  assert.doesNotMatch(text, /s3cret/, 'the password is not in the action log');
  assert.doesNotMatch(text, /alice/, 'nor the username');
  const authEntries = entries.filter((e) => e.tool === 'page_auth');
  assert.ok(authEntries.length > 0, 'the call is logged at all');
  // Only the successful call has a length to record; refusals are logged without any.
  assert.ok(
    authEntries.some((e) => e.usernameLength === 5),
    `only the username length is recorded: ${JSON.stringify(authEntries).slice(0, 300)}`,
  );
  assert.ok(
    authEntries.every((e) => e.username === undefined && e.password === undefined),
    'no entry carries the username or password themselves',
  );

  console.log('G-Auth:', JSON.stringify({ realm: ok.realm, answered: ok.answered, waited }));
});
