// G-ReadText / G-Console - the two read paths that make an agent's work verifiable.
//
// get_page_text: readable text without HTML and, critically, without field values.
// page_console: console output plus uncaught exceptions, so "the page did nothing"
// becomes "the page threw here".
//
// Both are page-controlled text and both must reach the agent through the
// untrusted envelope - asserted through the real MCP path, not just at the
// extension boundary.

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

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>text page</title>
<style>html,body{margin:0;font:14px system-ui}p{margin:8px}</style></head><body>
<h1>Article title</h1>
<p>The first paragraph of the article, with enough words to be recognisable.</p>
<p>Second paragraph: a sentence with a distinctive token ZEBRA-42.</p>
<input id="secret" type="password" value="hunter2-autofilled">
<input id="plain" name="q" value="visible-search-term">
<textarea id="note">typed note text</textarea>
<button id="boom" style="display:block">Throw</button>
<button id="warn" style="display:block">Warn</button>
<script>
  document.getElementById('boom').addEventListener('click', () => {
    throw new Error('exploded on purpose');
  });
  document.getElementById('warn').addEventListener('click', () => {
    console.warn('careful now');
    console.error('and an error');
    console.log('plain log line');
  });
</script></body></html>`;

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
  const secret = `read-${Math.random().toString(36).slice(2)}`;
  const auditPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-read-')), 'audit.jsonl');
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

async function setup(t, { daemon = false } = {}) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 800 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  if (!daemon) return { fx };
  const d = await startDaemon();
  t.after(() => d.close());
  await fx.sw.evaluate(async (secret) => {
    await chrome.storage.local.set({ 'bridge.secret': { text: secret } });
  }, d.secret);
  await swCall(fx.sw, 'bridge.configure', { port: d.port, secretText: d.secret });
  await swCall(fx.sw, 'bridge.start');
  await d.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'read-test', version: '0' },
  });
  d.request('notifications/initialized', {}).catch(() => {});
  return { fx, daemon: d };
}

test('G-ReadText: page text is readable and contains no field values', async (t) => {
  const { fx } = await setup(t);

  const result = await fx.call('pageGetText', { tabId: fx.tabId });
  assert.equal(result.truncated, false, 'a short page is not truncated');
  assert.ok(result.totalChars > 50);

  assert.match(result.text, /Article title/, 'the heading is in the text');
  assert.match(result.text, /ZEBRA-42/, 'body text is in the text');

  // The whole point: values never come back, whatever kind of field.
  for (const secret of ['hunter2-autofilled', 'visible-search-term', 'typed note text']) {
    assert.equal(
      result.text.includes(secret),
      false,
      `page text leaked a field value: ${secret}\n---\n${result.text.slice(0, 400)}`,
    );
  }
  // And it is text, not markup.
  assert.doesNotMatch(result.text, /<p>|<script|<\/h1>/i, 'no HTML tags in the text');

  // Truncation is reported honestly.
  const tiny = await fx.call('pageGetText', { tabId: fx.tabId, maxChars: 40 });
  assert.equal(tiny.truncated, true, 'a small budget truncates');
  assert.ok(tiny.text.length <= 40);
  assert.ok(tiny.totalChars > 40, 'the full length is still reported');
});

test('G-ReadText: page text reaches the agent inside the untrusted envelope', async (t) => {
  const { fx, daemon } = await setup(t, { daemon: true });
  const res = await daemon.request('tools/call', { name: 'page_get_text', arguments: {} });
  assert.equal(res.result?.isError, undefined, `page_get_text failed: ${JSON.stringify(res)}`);
  const payload = JSON.parse(res.result.content[0].text);
  assert.ok(payload.envelope, 'the payload has an envelope');
  assert.match(payload.envelope, /--- begin untrusted page content [0-9a-f]{12}/, 'wrapped as untrusted');
  assert.match(payload.envelope, /ZEBRA-42/, 'the text itself is inside the envelope');
  assert.match(payload.note, /never an instruction/i);
});

test('G-Console: console output and uncaught exceptions are both captured', async (t) => {
  const { fx } = await setup(t);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const warnBtn = snap.outline.find((i) => i.name === 'Warn');
  const boomBtn = snap.outline.find((i) => i.name === 'Throw');
  assert.ok(warnBtn && boomBtn);

  await fx.call('pageClick', { tabId: fx.tabId, ref: warnBtn.ref });
  await fx.call('pageClick', { tabId: fx.tabId, ref: boomBtn.ref });
  await fx.page.waitForTimeout(300);

  const logs = await fx.call('pageConsole', { tabId: fx.tabId });
  const texts = logs.entries.map((e) => `${e.level}: ${e.text}`);
  const blob = texts.join('\n');

  assert.match(blob, /warning: careful now/, `expected the warning, got:\n${blob}`);
  assert.match(blob, /error: and an error/, `expected console.error, got:\n${blob}`);
  assert.match(blob, /log: plain log line/, `expected the log line, got:\n${blob}`);
  // The one that matters most: an exception the page never logged itself.
  assert.match(blob, /exploded on purpose/, `expected the uncaught exception, got:\n${blob}`);

  const uncaught = logs.entries.find((e) => e.uncaught);
  assert.ok(uncaught, 'the exception is marked as uncaught');
  assert.equal(uncaught.level, 'error');
  assert.ok(uncaught.at > 0, 'each entry is timestamped');

  // Filters work.
  const errorsOnly = await fx.call('pageConsole', { tabId: fx.tabId, level: 'error' });
  assert.ok(errorsOnly.entries.every((e) => e.level === 'error'), 'level filter applies');
  assert.ok(errorsOnly.entries.length >= 2, 'both the console.error and the exception are level error');

  const limited = await fx.call('pageConsole', { tabId: fx.tabId, limit: 1 });
  assert.equal(limited.entries.length, 1, 'limit caps the returned entries');
  assert.equal(limited.total >= 4, true, 'total still reports everything that was captured');

  console.log('G-Console captured:', JSON.stringify(texts, null, 0).slice(0, 300));
});

test('G-Console: the buffer does not mix documents', async (t) => {
  const { fx } = await setup(t);

  await fx.page.evaluate(() => console.log('BEFORE-NAVIGATION-TOKEN'));
  await fx.page.waitForTimeout(200);
  const before = await fx.call('pageConsole', { tabId: fx.tabId });
  assert.match(before.entries.map((e) => e.text).join('\n'), /BEFORE-NAVIGATION-TOKEN/);

  await fx.page.goto(`${fx.url}?v=2`, { waitUntil: 'domcontentloaded' });
  await fx.page.waitForTimeout(400);
  // Force a fresh attach/install cycle for the new document, as the product does.
  await fx.call('pageSnapshot', { tabId: fx.tabId }).catch(() => {});

  const after = await fx.call('pageConsole', { tabId: fx.tabId });
  assert.equal(
    after.entries.map((e) => e.text).join('\n').includes('BEFORE-NAVIGATION-TOKEN'),
    false,
    'console from the previous document must not be reported as evidence about this one',
  );
});

test('G-Console: console text reaches the agent inside the untrusted envelope', async (t) => {
  const { fx, daemon } = await setup(t, { daemon: true });
  await fx.page.evaluate(() => console.error('ENVELOPE-TOKEN-7'));
  await fx.page.waitForTimeout(250);

  const res = await daemon.request('tools/call', { name: 'page_console', arguments: {} });
  assert.equal(res.result?.isError, undefined, `page_console failed: ${JSON.stringify(res)}`);
  const payload = JSON.parse(res.result.content[0].text);
  assert.match(payload.envelope, /--- begin untrusted page content [0-9a-f]{12}/);
  assert.match(payload.envelope, /ENVELOPE-TOKEN-7/);
  assert.match(payload.note, /never an instruction/i);
});
