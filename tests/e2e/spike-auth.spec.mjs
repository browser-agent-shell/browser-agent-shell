// Spike for phase 20: the two browser surfaces an agent cannot click.
//
//   1. HTTP basic auth. The 401 prompt is browser UI, not DOM, so page_snapshot shows an
//      empty body and every action sits behind a dialog nobody can dismiss from here.
//      Question: does Fetch.authRequired reach a session attached to a tab, and does
//      Fetch.continueWithAuth answer it?
//   2. Permission prompts (geolocation, notifications). Same shape. Question: does
//      Browser.grantPermissions reach a tab session, or is it browser-level only?
//
// Measure both. If a path does not work the honest answer is UNSUPPORTED with an
// explanation, not a tool that pretends.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { launchWithExtension, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>auth spike</title></head>
<body><h1 id="h">auth spike</h1></body></html>`;

test('spike: Fetch.authRequired and grantPermissions from a tab session', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/secret') {
      const header = req.headers.authorization ?? '';
      const expected = 'Basic ' + Buffer.from('user:pass').toString('base64');
      if (header !== expected) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="spike"', 'content-type': 'text/plain' });
        res.end('auth required');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>secret</title><h1>secret area</h1>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const env = await launchWithExtension();
  t.after(async () => { await env.close(); await new Promise((r) => server.close(r)); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // Open the plain page first: Playwright's own goto would surface the 401 as a
  // navigation error before the interceptor is even armed. The navigation to /secret is
  // done through the product, which is the path a real session takes.
  const page = await env.newPage(origin + '/plain');
  const tabId = await env.sw.evaluate(async (o) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(o))?.id ?? null;
  }, origin);
  await swCall(env.sw, 'grant', origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // 1. Fetch domain, with the answer supplied when auth is demanded.
  const fetchResult = await env.sw.evaluate(async ([id, pattern]) => {
    const out = { enable: null, authRequired: null, pauses: 0, continued: 0, errors: [] };
    const listener = async (source, method, params) => {
      if (source?.tabId !== id) return;
      try {
        if (method === 'Fetch.requestPaused') {
          out.pauses += 1;
          const hasAuth = params.authChallenge;
          if (hasAuth) {
            out.authRequired = { scheme: params.authChallenge.scheme, realm: params.authChallenge.realm };
            await chrome.debugger.sendCommand({ tabId: id }, 'Fetch.continueWithAuth', {
              requestId: params.requestId,
              authChallengeResponse: { response: 'ProvideCredentials', username: 'user', password: 'pass' },
            });
          } else {
            await chrome.debugger.sendCommand({ tabId: id }, 'Fetch.continueRequest', { requestId: params.requestId });
          }
          out.continued += 1;
        }
      } catch (err) {
        out.errors.push(String(err?.message ?? err));
      }
    };
    chrome.debugger.onEvent.addListener(listener);
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Fetch.enable', {
        patterns: [{ urlPattern: pattern, requestStage: 'Request' }],
      });
      out.enable = 'ok';
    } catch (err) {
      out.enable = String(err?.message ?? err);
    }
    return out;
  }, [tabId, '*']);
  console.log('SPIKE Fetch.enable:', JSON.stringify({ enable: fetchResult.enable }));

  // Navigate into the protected path, through the product, with the interceptor armed.
  await swCall(env.sw, 'pageNavigate', { tabId, url: origin + '/secret' });
  await new Promise((r) => setTimeout(r, 2500));
  console.log('SPIKE Fetch events:', JSON.stringify({ enable: fetchResult.enable, pauses: fetchResult.pauses, auth: fetchResult.authRequired, errors: fetchResult.errors }));

  const afterAuth = await page.evaluate(() => ({ title: document.title, h1: document.querySelector('h1')?.textContent ?? null }));
  console.log('SPIKE after Fetch auth:', JSON.stringify(afterAuth));

  await env.sw.evaluate(async (id) => {
    await chrome.debugger.sendCommand({ tabId: id }, 'Fetch.disable').catch(() => {});
    return true;
  }, tabId);

  // 2. Permission granting.
  const perms = await env.sw.evaluate(async (id) => {
    const out = { browser: null, setPermission: null };
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Browser.grantPermissions', {
        permissions: ['geolocation'],
        origin: undefined,
      });
      out.browser = 'ok';
    } catch (err) {
      out.browser = String(err?.message ?? err);
    }
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Browser.setPermission', {
        permission: { name: 'geolocation' },
        setting: 'granted',
      });
      out.setPermission = 'ok';
    } catch (err) {
      out.setPermission = String(err?.message ?? err);
    }
    return out;
  }, tabId);
  console.log('SPIKE permissions:', JSON.stringify(perms));

  assert.ok(true);
});
