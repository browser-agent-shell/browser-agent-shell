// The extension's poll loop against a real daemon bridge: an idle loop must hold a
// long-poll open instead of spinning, and must not re-create its alarm per poll.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createBridge } from '../../daemon/bridge.mjs';

const SECRET = 'bridge-client-test-secret';
const POLL_MS = 300;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-bridge-client-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const realFetch = globalThis.fetch;

const alarmsCreated = [];
const polls = [];
let keepAlives = 0;
let bridge;
let client;

/** Enough of chrome.* for the modules the client imports; unknown events are inert. */
function fakeChrome() {
  const area = { get: async () => ({}), set: async () => {}, remove: async () => {} };
  const event = { addListener() {} };
  const inert = new Proxy({}, { get: () => event });
  const known = {
    storage: { local: area, session: area, onChanged: event },
    alarms: {
      create: async (name) => {
        alarmsCreated.push(name);
      },
      onAlarm: event,
    },
    runtime: {
      getPlatformInfo: async () => {
        keepAlives += 1;
        return { os: 'mac' };
      },
      onMessage: event,
    },
  };
  return new Proxy(known, { get: (target, key) => target[key] ?? inert });
}

before(async () => {
  process.env.CAS_AUDIT_PATH = path.join(tmpDir, 'audit.jsonl');
  // The client asks for 20 s; the daemon caps it, which keeps this test short.
  bridge = await createBridge({ secret: SECRET, port: 0, jobTimeoutMs: 3000, pollMaxMs: POLL_MS });
  globalThis.chrome = fakeChrome();
  globalThis.fetch = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/jobs') polls.push(Number(searchParams.get('wait')));
    return realFetch(url, init);
  };
  client = await import('../../extension/src/bridge-client.mjs');
  await client.configure({ port: bridge.port, host: '127.0.0.1', secretText: SECRET });
});

after(async () => {
  client?.stop();
  await bridge?.close();
  globalThis.fetch = realFetch;
  delete globalThis.chrome;
  delete globalThis.__agentShell;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('an idle loop long-polls, and still picks a job up at once', async () => {
  globalThis.__agentShell = { tabsList: async () => ({ tabs: [] }) };
  await client.start();
  await sleep(POLL_MS * 4);

  assert.equal(client.status().health.state, 'ok', client.status().health.detail ?? '');
  assert.ok(polls.length >= 2 && polls.length <= 6, `expected a few held polls, saw ${polls.length}`);
  assert.ok(polls.every((wait) => wait === 20_000), `every poll must ask to wait: ${polls}`);
  assert.deepEqual(alarmsCreated, ['cas-bridge-poll'], 'the alarm is created once, not per poll');
  assert.ok(keepAlives >= 2, 'each poll must touch an extension API to keep the worker alive');

  const started = Date.now();
  const outcome = await bridge.callTool({ tool: 'tabs_list', args: {} });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.ok(Date.now() - started < POLL_MS, 'a held poll must deliver the job immediately');
});
