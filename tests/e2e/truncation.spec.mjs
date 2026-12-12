// G-Truncation — when the walker stops early, the agent must be told.
//
// The dangerous failure is not a slow snapshot. It is a snapshot that looks
// complete: the agent reads it, concludes the page does not contain something,
// and reports that to the user. So the gate asserts the notice appears exactly
// when truncation happens, and does not appear when it does not — a notice on
// every snapshot would be noise the agent learns to ignore.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fixture } from './_fixture.mjs';
import { ROOT, swCall } from './_harness.mjs';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startDaemon() {
  const port = await freePort();
  const secret = `trunc-${Math.random().toString(36).slice(2)}`;
  const auditPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-trunc-')), 'audit.jsonl');
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon/run.mjs')], {
    env: { ...process.env, AGENT_SHELL_PORT: String(port), CAS_BRIDGE_SECRET: secret, CAS_AUDIT_PATH: auditPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });
  const request = (method, params = {}, timeoutMs = 45000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const deadline = Date.now() + 10000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (Date.now() > deadline) throw new Error('daemon did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    secret,
    request,
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 1500);
      });
    },
  };
}

/** A page with a lot of interactive nodes, so a node budget can actually bite. */
function hugePage(count) {
  const rows = Array.from(
    { length: count },
    (_, i) => `<div class="r"><a href="#l${i}">link ${i}</a><button>act ${i}</button></div>`,
  ).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>huge</title>
<style>body{margin:0;font:12px system-ui}.r{padding:2px}</style></head><body>
<h1>huge page</h1>
${rows}
</body></html>`;
}

test('G-Truncation: a node budget cut is reported, and the page is not claimed complete', async (t) => {
  const fx = await fixture({ html: hugePage(4000), viewport: { width: 1000, height: 800 }, headless: true });
  t.after(() => fx.close());

  // A deliberately tiny budget: the point is the reporting, not the walker's speed.
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId, maxNodes: 200 });
  assert.equal(snap.diagnostics.truncated, true, 'the snapshot must know it was truncated');
  assert.equal(snap.diagnostics.truncatedReason, 'nodes', `reason was ${snap.diagnostics.truncatedReason}`);
  assert.ok(snap.diagnostics.shown >= 0, 'shown is reported');
  assert.ok(snap.diagnostics.reached >= 200, `reached should be at least the budget, got ${snap.diagnostics.reached}`);
  assert.ok(
    snap.outline.length < 8000,
    `the outline must actually be cut, got ${snap.outline.length} entries for ${4000 * 2} interactive nodes`,
  );

  // And with a generous budget the same page is not truncated: the flag tracks
  // reality rather than being always-on.
  const full = await fx.call('pageSnapshot', { tabId: fx.tabId, maxNodes: 50000, budgetMs: 8000 });
  assert.equal(full.diagnostics.truncated, false, `a full walk must not claim truncation (reason ${full.diagnostics.truncatedReason})`);
  assert.ok(full.outline.length > snap.outline.length, 'the full walk sees more');
  console.log('G-Truncation:', JSON.stringify({
    cut: { shown: snap.outline.length, reached: snap.diagnostics.reached, reason: snap.diagnostics.truncatedReason },
    full: { shown: full.outline.length },
  }));
});

test('G-Truncation: a depth cut is reported as depth, not as time', async (t) => {
  const depth = 24;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>deep</title></head><body>
${'<div>'.repeat(depth)}<button>Deep</button>${'</div>'.repeat(depth)}
</body></html>`;
  const fx = await fixture({ html, headless: true });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId, maxDepth: 10 });
  assert.equal(snap.diagnostics.truncated, true);
  assert.equal(snap.diagnostics.truncatedReason, 'depth', `reason was ${snap.diagnostics.truncatedReason}`);
  assert.equal(
    snap.outline.some((i) => i.name === 'Deep'),
    false,
    'the cut really did hide the deep button',
  );
});

test('G-Truncation: the MCP result carries the notice outside the untrusted envelope', async (t) => {
  const fx = await fixture({ html: hugePage(4000), viewport: { width: 1000, height: 800 }, headless: true });
  t.after(() => fx.close());

  const daemon = await startDaemon();
  t.after(() => daemon.close());

  await fx.call('grant', fx.origin);
  await fx.call('tabsSelect', fx.tabId);
  await fx.sw.evaluate(async (secret) => {
    await chrome.storage.local.set({ 'bridge.secret': { text: secret } });
  }, daemon.secret);
  await swCall(fx.sw, 'bridge.configure', { port: daemon.port, secretText: daemon.secret });
  await swCall(fx.sw, 'bridge.start');

  await daemon.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'trunc-test', version: '0' },
  });
  daemon.request('notifications/initialized', {}).catch(() => {});

  const cut = await daemon.request('tools/call', {
    name: 'page_snapshot',
    arguments: { tabId: fx.tabId, maxNodes: 200 },
  });
  const cutPayload = JSON.parse(cut.result.content[0].text);
  assert.equal(cutPayload.truncated, true, 'the MCP payload says truncated');
  assert.ok(cutPayload.truncationNotice, 'and carries a notice');
  assert.match(cutPayload.truncationNotice, /NOT seen the whole page/i, 'the notice is unambiguous');
  assert.match(cutPayload.truncationNotice, /showing \d+ elements/);
  // The notice must be structural, not page text: it is outside the envelope.
  assert.equal(
    cutPayload.envelope.includes('NOT seen the whole page'),
    false,
    'the truncation notice must not be buried inside the untrusted envelope',
  );

  // A page that fits produces no notice — so the agent does not learn to ignore it.
  const full = await daemon.request('tools/call', {
    name: 'page_snapshot',
    arguments: { tabId: fx.tabId, maxNodes: 50000, budgetMs: 8000 },
  });
  const fullPayload = JSON.parse(full.result.content[0].text);
  assert.equal(fullPayload.truncated, false);
  assert.equal(fullPayload.truncationNotice, undefined, 'no notice when nothing was cut');

  console.log('G-Truncation MCP notice:', cutPayload.truncationNotice);
});
