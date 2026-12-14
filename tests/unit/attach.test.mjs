// Attaching to a daemon that is already running.
//
// Measured before this existed: an MCP client spawning daemon/mcp/server.mjs while
// the extension's daemon held port 8899 died with
//
//     Error: listen EADDRINUSE: address already in use 127.0.0.1:8899
//     exit code 1
//
// That is the setup every user has, because the native host starts the daemon. So
// "works with any MCP client" was false in practice: the second client crashed on
// start. These tests pin the two halves of the fix: the client-shaped bridge, and
// the decision to attach rather than die.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAttachedBridge, readAttachableSession } from '../../daemon/attach.mjs';
import { TOOL_NAMES } from '../../shared/mcp-tools.mjs';
import { getSecret, hmacHex } from '../../daemon/pairing.mjs';

/** What the real daemon sends to prove it holds the secret. */
const proof = (message) => hmacHex(message);

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cas-attach-'));
}

test('attach: readAttachableSession returns the port and secret from the session file', () => {
  const home = tempHome();
  const file = path.join(home, 'session.json');
  fs.writeFileSync(file, JSON.stringify({ port: 9012, secret: 's'.repeat(64), pid: process.pid }));

  const session = readAttachableSession({ sessionPath: file, isAlive: () => true });
  assert.equal(session.port, 9012);
  assert.equal(session.secret, 's'.repeat(64));
});

test('attach: a stale session is not attachable', () => {
  const home = tempHome();
  const file = path.join(home, 'session.json');
  fs.writeFileSync(file, JSON.stringify({ port: 9012, secret: 'x', pid: 999999 }));

  const session = readAttachableSession({ sessionPath: file, isAlive: () => false });
  assert.equal(session, null, 'the daemon recorded there is not running');
});

test('attach: a missing or malformed session is not attachable', () => {
  const home = tempHome();
  assert.equal(readAttachableSession({ sessionPath: path.join(home, 'nope.json') }), null);

  const bad = path.join(home, 'bad.json');
  fs.writeFileSync(bad, '{"port":"not a number","secret":123}');
  assert.equal(readAttachableSession({ sessionPath: bad }), null);
});

test('attach: the bridge signature matches what the daemon verifies', async () => {
  // Signed with the same payload string daemon/pairing.mjs uses. A mismatch here
  // fails as a 403 at runtime, which is a miserable thing to debug from inside an
  // MCP client that only shows "tool failed".
  // `signRequest` signs with the secret pairing.mjs loaded for this process, so the
  // test has to use that same one. A literal here would sign with a different key and
  // the stub would correctly reject it, which is what the first version of this test
  // did.
  const { signRequest, getSecret } = await import('../../daemon/pairing.mjs');
  const secret = getSecret();

  // A stub daemon that checks exactly what the real one checks.
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/challenge') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-cas-challenge-proof': proof('n1.challenge') });
        res.end(JSON.stringify({ nonce: 'n1' }));
        return;
      }
      const expected = signRequest({
        nonce: req.headers['x-cas-nonce'],
        ts: Number(req.headers['x-cas-ts']),
        method: 'POST',
        path: '/call',
        body,
      });
      if (req.headers['x-cas-hmac'] !== expected.hmac) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'signature did not verify' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-cas-proof': proof('n1.ok') });
      res.end(JSON.stringify({ ok: true, result: { tabs: [{ tabId: 1 }] } }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const bridge = createAttachedBridge({ port, secret });
    const outcome = await bridge.callTool({ tool: 'tabs_list', args: {} });
    assert.equal(outcome.ok, true, `expected success, got ${JSON.stringify(outcome)}`);
    assert.equal(outcome.result.tabs.length, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('attach: a refusal from the daemon comes back as a refusal, not a throw', async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/challenge') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-cas-challenge-proof': proof('n2.challenge') });
        res.end(JSON.stringify({ nonce: 'n2' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-cas-proof': proof('n2.ok') });
      res.end(JSON.stringify({ ok: false, code: 'PAUSED', message: 'the agent is paused' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const bridge = createAttachedBridge({ port, secret: getSecret() });
    const outcome = await bridge.callTool({ tool: 'page_click', args: { ref: 'e1' } });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'PAUSED', 'the code must survive so the agent can react to it');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('attach: a second daemon on a taken port attaches instead of exiting', async (t) => {
  // The real scenario, end to end: one daemon owns the bridge (as the native host
  // leaves it), then an MCP client spawns the stdio server with the same port. Before
  // the fix that process exited 1 with EADDRINUSE and the client saw a dead server.
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const home = tempHome();
  const port = String(24000 + Math.floor(Math.random() * 1500));
  const env = { ...process.env, HOME: home, AGENT_SHELL_PORT: port, CAS_PUBLISH_SESSION: '1' };

  const first = spawn(process.execPath, [path.join(ROOT, 'daemon/mcp/server.mjs'), '--serve'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  t.after(() => {
    try {
      first.kill('SIGTERM');
    } catch {
      /* gone */
    }
  });

  const file = path.join(home, '.browser-agent-shell', 'session.json');
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(fs.existsSync(file), 'the first daemon never published a session');

  // The second one: an MCP client's stdio server, same HOME, same port.
  const second = spawn(process.execPath, [path.join(ROOT, 'daemon/mcp/server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  t.after(() => {
    try {
      second.kill('SIGTERM');
    } catch {
      /* gone */
    }
  });

  let out = '';
  let err = '';
  second.stdout.on('data', (d) => {
    out += d;
  });
  second.stderr.on('data', (d) => {
    err += d;
  });
  second.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'second', version: '1' } },
    })}\n`,
  );
  second.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  second.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);

  const answered = await (async () => {
    for (let i = 0; i < 60; i++) {
      const lines = out.split('\n').filter(Boolean).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      });
      const list = lines.find((l) => l?.id === 2);
      if (list) return list;
      if (second.exitCode !== null) return null;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })();

  assert.equal(second.exitCode, null, `the second daemon exited; stderr: ${err.slice(-300)}`);
  assert.ok(answered, `no tools/list answer; stderr: ${err.slice(-300)}`);
  // Against the registry, not a literal: the point of the assertion is "the whole
  // surface", and a hardcoded count turns every new tool into an unrelated failure.
  assert.equal(answered.result.tools.length, TOOL_NAMES.length, 'the attached server exposes the full tool surface');
  assert.match(err, /attached to it/, 'and says it attached rather than pretending to own the bridge');

  // The session file still belongs to the first daemon: attaching must not rewrite it.
  const session = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(String(session.port), port);
});
