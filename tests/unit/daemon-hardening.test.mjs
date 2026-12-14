// The daemon's own defences: several clients, pairing under load, a verified attach,
// an audit that cannot be reversed, and MCP version negotiation.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-harden-'));
process.env.CAS_AUDIT_PATH = path.join(tmpDir, 'audit.jsonl');
process.env.CAS_BRIDGE_SECRET = 'hardening-test-secret';

const { createBridge } = await import('../../daemon/bridge.mjs');
const { createAttachedBridge } = await import('../../daemon/attach.mjs');
const audit = await import('../../daemon/audit.mjs');
const pairing = await import('../../daemon/pairing.mjs');
const { createMcpServer } = await import('../../daemon/mcp/server.mjs');

let bridge;
before(async () => {
  pairing.setSecret('hardening-test-secret');
  bridge = await createBridge({ port: 0, host: '127.0.0.1', jobTimeoutMs: 4000, logger: () => {} });
});
after(async () => {
  await bridge?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function get(base, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, base);
    http
      .get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      })
      .on('error', reject);
  });
}

/** Play the extension: take one job, answer it with `answer(job)`. */
async function serveOne(answer) {
  const nonce = JSON.parse((await get(bridge.url, '/challenge')).text).nonce;
  const signed = pairing.signRequest({ nonce, method: 'GET', path: '/jobs', body: '' });
  const polled = await get(bridge.url, '/jobs?wait=3000', {
    'x-cas-nonce': nonce,
    'x-cas-ts': String(signed.ts),
    'x-cas-hmac': signed.hmac,
  });
  const job = JSON.parse(polled.text).job;
  const body = JSON.stringify(await answer(job));
  const n2 = JSON.parse((await get(bridge.url, '/challenge')).text).nonce;
  const s2 = pairing.signRequest({ nonce: n2, method: 'POST', path: `/jobs/${job.id}/result`, body });
  await fetch(`${bridge.url}/jobs/${job.id}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cas-nonce': n2, 'x-cas-ts': String(s2.ts), 'x-cas-hmac': s2.hmac },
    body,
  });
  return job;
}

test('each client’s calls carry its own clientId to the extension', async () => {
  const a = createAttachedBridge({ port: bridge.port, secret: 'hardening-test-secret', clientId: 'client-a' });
  const b = createAttachedBridge({ port: bridge.port, secret: 'hardening-test-secret', clientId: 'client-b' });
  const call = a.callTool({ tool: 'tabs_list', args: {} });
  const job = await serveOne(() => ({ ok: true, result: { tabs: [] } }));
  assert.equal(job.clientId, 'client-a');
  assert.equal((await call).ok, true);
  const call2 = b.callTool({ tool: 'tabs_list', args: {} });
  const job2 = await serveOne(() => ({ ok: true, result: { tabs: [] } }));
  assert.equal(job2.clientId, 'client-b');
  await call2;
});

test('one client leaving does not cancel another client’s job', async () => {
  const a = createAttachedBridge({ port: bridge.port, secret: 'hardening-test-secret', clientId: 'leaver' });
  const b = createAttachedBridge({ port: bridge.port, secret: 'hardening-test-secret', clientId: 'stayer' });
  const pending = b.callTool({ tool: 'tabs_list', args: {} });
  await a.close();
  await serveOne(() => ({ ok: true, result: { tabs: [{ tabId: 7 }] } }));
  const outcome = await pending;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
});

test('a flood of challenges does not push out a nonce already handed out', async () => {
  const nonce = JSON.parse((await get(bridge.url, '/challenge')).text).nonce;
  let refused = 0;
  for (let i = 0; i < 300; i++) {
    const res = await get(bridge.url, '/challenge');
    if (res.status === 429) refused += 1;
  }
  assert.ok(refused > 0, 'the store refuses once full instead of evicting');
  const signed = pairing.signRequest({ nonce, method: 'GET', path: '/jobs', body: '' });
  const res = await get(bridge.url, '/jobs?wait=0', { 'x-cas-nonce': nonce, 'x-cas-ts': String(signed.ts), 'x-cas-hmac': signed.hmac });
  assert.ok(res.status === 200 || res.status === 204, `the earlier nonce still works: ${res.status} ${res.text}`);
});

test('attach refuses a daemon that cannot prove it holds the secret, before sending anything', async () => {
  let sawCall = false;
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/challenge') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ nonce: 'n-fake' }));
        return;
      }
      sawCall = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: {} }));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  try {
    const client = createAttachedBridge({ port: fake.address().port, secret: 'hardening-test-secret' });
    const outcome = await client.callTool({ tool: 'page_auth', args: { url: 'https://x.test', username: 'u', password: 'p' } });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'BAD_PROOF');
    assert.equal(outcome.mayHaveRun, false);
    assert.equal(sawCall, false, 'the signed body (with the password) was never sent');
  } finally {
    await new Promise((r) => fake.close(r));
  }
});

test('the audit hash is keyed and skips typed text; MCP-level refusals are audited', async () => {
  const plain = crypto.createHash('sha256').update(audit.canonicalJson({ text: '1234' })).digest('hex').slice(0, 16);
  assert.notEqual(audit.argsHash({ text: '1234' }), plain, 'not a bare sha256 anyone can recompute');
  assert.equal(audit.argsHash({ ref: 'e1', text: '1234' }), audit.argsHash({ ref: 'e1', text: '9999' }), 'typed text is not hashed');

  const lines = [];
  const mcp = createMcpServer({ bridge, version: '0', output: { write: (s) => lines.push(JSON.parse(s)) }, logger: () => {} });
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'page_click', arguments: { nope: 1 } } }));
  const rows = await audit.readAudit();
  assert.ok(rows.some((r) => r.tool === 'page_click' && r.outcome === 'refused' && r.code === 'BAD_ARGS'), JSON.stringify(rows.slice(-3)));
});

test('MCP: an older protocol version is accepted, and nothing runs before initialize', async () => {
  const lines = [];
  const mcp = createMcpServer({ bridge, version: '0', output: { write: (s) => lines.push(JSON.parse(s)) }, logger: () => {} });
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.ok(lines[0].error, 'tools/list before initialize is refused');

  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } }));
  assert.equal(lines[1].result.protocolVersion, '2024-11-05');

  const newer = [];
  const mcp2 = createMcpServer({ bridge, version: '0', output: { write: (s) => newer.push(JSON.parse(s)) }, logger: () => {} });
  await mcp2.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }));
  assert.equal(newer[0].result.protocolVersion, '2025-11-25');
  await mcp2.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'page_click', arguments: { nope: 1 } } }));
  assert.equal(newer[1].result?.isError, true, 'from 2025-11-25 a bad argument is a tool error the model can fix');

  const future = [];
  const mcp3 = createMcpServer({ bridge, version: '0', output: { write: (s) => future.push(JSON.parse(s)) }, logger: () => {} });
  await mcp3.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }));
  assert.equal(future[0].result.protocolVersion, '2025-11-25', 'an unknown version gets the newest this server speaks');
});
