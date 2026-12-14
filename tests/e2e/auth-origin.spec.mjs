// G-AuthOrigin: credentials go only to the origin the caller named.
//
//   1. A url on 127.0.0.1 that redirects to localhost, where the challenge comes from:
//      refused, and the localhost server never sees an authorization header.
//   2. Wrong credentials in a fresh browser (nothing cached from an earlier success)
//      fail with "rejected those credentials".

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, swCall } from './_harness.mjs';

test('G-AuthOrigin: no credentials for a redirected origin; a wrong password is rejected', async (t) => {
  const authHeaders = [];
  const server = http.createServer((req, res) => {
    const host = req.headers.host ?? '';
    if (req.headers.authorization) authHeaders.push({ host, path: req.url });
    if (req.url.startsWith('/jump')) {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/secret` });
      res.end();
      return;
    }
    if (req.url.startsWith('/secret')) {
      if (req.headers.authorization !== 'Basic ' + Buffer.from('alice:s3cret').toString('base64')) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="staging"' });
        res.end('auth required');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>staging</title><h1>secret area</h1>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>open</title><h1>open</h1>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await new Promise((r) => server.close(r));
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);
  await env.newPage(origin + '/open');
  const tabId = await env.sw.evaluate(async (o) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(o))?.id ?? null;
  }, origin);
  await swCall(env.sw, 'grant', origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  await assert.rejects(
    () => swCall(env.sw, 'pageAuth', { tabId, url: origin + '/jump', username: 'alice', password: 's3cret', timeoutMs: 8000 }),
    (err) => {
      assert.match(String(err.message), /localhost.*asked|Nothing was sent/i, String(err.message));
      return true;
    },
  );
  assert.deepEqual(authHeaders, [], 'no server received an authorization header');

  await assert.rejects(
    () => swCall(env.sw, 'pageAuth', { tabId, url: origin + '/secret', username: 'alice', password: 'wrong', timeoutMs: 8000 }),
    (err) => {
      assert.match(String(err.message), /rejected those credentials/, String(err.message));
      return true;
    },
  );
});
