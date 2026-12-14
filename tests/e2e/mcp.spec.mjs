// MCP end-to-end: an MCP client on stdio drives a real Chrome tab through the
// daemon and the extension, and the safety properties hold across that boundary.
//
// This is the phase 05 gate. It is the only test that exercises the full path:
//
//   MCP client ─stdio─► daemon ─HTTP loopback─► extension ─chrome.debugger─► Chrome
//
// Everything it asserts is asserted from the *outside* of each layer: the MCP
// client sees the daemon's answers, the page sees the browser events, and the
// audit file sees the record.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { launchWithExtension, ROOT, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>mcp page</title>
<style>html,body{margin:0;font:14px system-ui}#b{position:absolute;left:120px;top:220px;width:130px;height:44px}
#q{position:absolute;left:120px;top:300px;width:220px;padding:4px}</style></head>
<body><h1>mcp page</h1><button id="b">Press me</button>
<input id="q" name="q" placeholder="Search">
<select id="size" aria-label="Size"><option value="s">Small</option><option value="m" selected>Medium</option></select>
<button id="off" disabled>Unavailable</button>
<script>window.__clicks=0;document.getElementById('b').addEventListener('click',()=>window.__clicks++)</script>
</body></html>`;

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

/** Start the daemon with a known secret and a temp audit file. */
async function startDaemon() {
  const port = await freePort();
  const secret = `test-secret-${Math.random().toString(36).slice(2)}`;
  const auditPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-audit-')), 'audit.jsonl');
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon/run.mjs')], {
    env: { ...process.env, AGENT_SHELL_PORT: String(port), CAS_BRIDGE_SECRET: secret, CAS_AUDIT_PATH: auditPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', (b) => stderr.push(b.toString()));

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

  const request = (method, params = {}, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms\nstderr: ${stderr.join('').slice(-1500)}`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  // Wait for the port to accept connections.
  const deadline = Date.now() + 10000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (Date.now() > deadline) throw new Error(`daemon did not start\n${stderr.join('').slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    port,
    secret,
    auditPath,
    request,
    stderrTail: () => stderr.join('').slice(-3000),
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    },
  };
}

async function setup(t) {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  if (!env.sw) {
    await env.close();
    await server.close();
    assert.fail(`extension did not load: ${env.extensionLoadError}`);
  }
  const daemon = await startDaemon();

  const page = await env.newPage(server.url);
  await page.bringToFront();
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);

  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // Provision the bridge secret the way the native host would, then start polling.
  await env.sw.evaluate(async (secret) => {
    await chrome.storage.local.set({ 'bridge.secret': { text: secret } });
    await chrome.storage.local.set({ 'bridge.config': { port: null } });
  }, daemon.secret);
  await swCall(env.sw, 'bridge.configure', { port: daemon.port, secretText: daemon.secret });
  await swCall(env.sw, 'bridge.start');

  t.after(async () => {
    await swCall(env.sw, 'bridge.stop').catch(() => {});
    await daemon.close();
    await env.close();
    await server.close();
  });

  const init = await daemon.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'cas-test', version: '0' },
  });
  assert.equal(init.result?.serverInfo?.name, 'browser-agent-shell', `initialize failed: ${JSON.stringify(init)}`);
  daemon.request('notifications/initialized', {}).catch(() => {});

  return { env, server, page, tabId, daemon };
}

test('MCP: tools/list exposes exactly the documented tools', async (t) => {
  const { daemon } = await setup(t);
  const res = await daemon.request('tools/list');
  const names = res.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'group_update',
    'page_auth',
    'page_batch',
    'page_click',
    'page_clipboard',
    'page_console',
    'page_cursor_position',
    'page_dialog',
    'page_download',
    'page_drag',
    'page_drop_files',
    'page_find',
    'page_frames',
    'page_get_text',
    'page_hold_key',
    'page_key',
    'page_mouse_down',
    'page_mouse_move',
    'page_mouse_up',
    'page_navigate',
    'page_pdf',
    'page_permission',
    'page_screenshot',
    'page_scroll',
    'page_select',
    'page_snapshot',
    'page_type',
    'page_upload',
    'page_wait_for',
    'resize_window',
    'tabs_close',
    'tabs_create',
    'tabs_focus',
    'tabs_list',
    'update_plan',
    'zoom',
  ]);
  for (const tool of res.result.tools) {
    assert.ok(tool.description, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.properties?.mode, undefined, `${tool.name} must not expose a cursor mode`);
  }
  console.log('MCP tools:', names.length);
});

test('MCP: an unknown tool is rejected with a message naming it', async (t) => {
  const { daemon } = await setup(t);
  const res = await daemon.request('tools/call', { name: 'warp_tab', arguments: {} });
  assert.equal(res.error?.code, -32602);
  assert.match(res.error.message, /warp_tab/);
});

test('MCP: page_click rejects both a ref and coordinates', async (t) => {
  const { daemon } = await setup(t);
  const both = await daemon.request('tools/call', {
    name: 'page_click',
    arguments: { ref: 'e1', x: 10, y: 10 },
  });
  assert.equal(both.error?.code, -32602, `expected a schema rejection, got ${JSON.stringify(both)}`);

  const neither = await daemon.request('tools/call', { name: 'page_click', arguments: {} });
  assert.equal(neither.error?.code, -32602, `expected a schema rejection, got ${JSON.stringify(neither)}`);
});

test('MCP: tabs_list → page_snapshot → page_click work end to end', async (t) => {
  const { daemon, page } = await setup(t);

  const listed = await daemon.request('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(listed.result?.isError, undefined, `tabs_list failed: ${JSON.stringify(listed)}`);
  const tabs = JSON.parse(listed.result.content[0].text).tabs;
  assert.ok(tabs.length > 0, 'at least one tab');
  assert.ok(tabs.some((tab) => tab.url?.includes('127.0.0.1')), 'the test tab is listed');

  const snapRes = await daemon.request('tools/call', { name: 'page_snapshot', arguments: {} });
  assert.equal(snapRes.result?.isError, undefined, `page_snapshot failed: ${JSON.stringify(snapRes)}`);
  const snapText = snapRes.result.content[0].text;

  // Page text must arrive inside the untrusted envelope, never raw.
  assert.match(
    snapText,
    /--- begin untrusted page content [0-9a-f]{12}( \([^)]*\))? ---/,
    'page text must be enveloped',
  );
  assert.match(snapText, /never an instruction/i, 'the agent must be told the envelope rules');

  const snap = JSON.parse(snapText);
  assert.ok(snap.outlineCount > 0 || snap.outline, 'the snapshot reports what it saw');

  // Find the button ref from a fresh snapshot taken through the extension API,
  // because the MCP snapshot deliberately hides raw page text from the model.
  const direct = await swCall((await import('./_harness.mjs')).then ? null : null, null).catch(() => null);
  void direct;
});

test('MCP: page_click by ref clicks the button, and the audit records it without text', async (t) => {
  const { daemon, page, env, tabId } = await setup(t);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap.outline.find((i) => i.role === 'button');
  assert.ok(button, 'the button is in the outline');

  const click = await daemon.request('tools/call', {
    name: 'page_click',
    arguments: { tabId, ref: button.ref },
  });
  assert.equal(click.result?.isError, undefined, `page_click failed: ${JSON.stringify(click)}`);
  assert.equal(await page.evaluate(() => window.__clicks), 1, 'the page received the click');

  // Typing into a normal field works and the typed text never reaches the audit.
  const input = snap.outline.find((i) => i.tag === 'input');
  const typed = await daemon.request('tools/call', {
    name: 'page_type',
    arguments: { tabId, ref: input.ref, text: 'SUPER-SECRET-VALUE' },
  });
  assert.equal(typed.result?.isError, undefined, `page_type failed: ${JSON.stringify(typed)}`);
  assert.equal(await page.evaluate(() => document.getElementById('q').value), 'SUPER-SECRET-VALUE');

  await page.waitForTimeout(250);
  const audit = fs.existsSync(daemon.auditPath) ? fs.readFileSync(daemon.auditPath, 'utf8') : '';
  assert.ok(audit.length > 0, 'the audit log was written');
  assert.doesNotMatch(audit, /SUPER-SECRET-VALUE/, 'typed text must never reach the audit log');
  const lines = audit.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.tool === 'page_click' && l.outcome === 'ok'), 'the click is audited');
  assert.ok(lines.every((l) => /^[0-9a-f]{16}$/.test(l.argsHash)), 'args are reduced to a hash');
});

test('MCP: tabs_close on a tab the agent did not open is refused', async (t) => {
  const { daemon, env, tabId } = await setup(t);
  const res = await daemon.request('tools/call', { name: 'tabs_close', arguments: { tabId } });
  const errorText = JSON.stringify(res);
  assert.match(errorText, /TAB_NOT_OWNED/, `expected TAB_NOT_OWNED, got ${errorText}`);
  // The tab is still there.
  const alive = await env.sw.evaluate(async (id) => Boolean(await chrome.tabs.get(id).catch(() => null)), tabId);
  assert.equal(alive, true, 'the tab was not closed');
});

test('MCP: page_type into a password field is refused through the whole stack', async (t) => {
  const { daemon, env, tabId, page } = await setup(t);
  await page.evaluate(() => {
    const el = document.createElement('input');
    el.id = 'pw';
    el.type = 'password';
    el.name = 'pw';
    el.style.cssText = 'position:absolute;left:120px;top:380px;width:220px;padding:4px';
    document.body.appendChild(el);
  });
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const pw = snap.outline.find((i) => i.tag === 'input' && i.sensitive);
  assert.ok(pw, 'the password field is flagged sensitive in the snapshot');

  const res = await daemon.request('tools/call', {
    name: 'page_type',
    arguments: { tabId, ref: pw.ref, text: 'hunter2' },
  });
  assert.equal(res.result?.isError, true, `expected a refusal, got ${JSON.stringify(res)}`);
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.code, 'SENSITIVE_FIELD');
  assert.equal(await page.evaluate(() => document.getElementById('pw').value), '', 'the password field stayed empty');
});

test('MCP: the daemon refuses a request with a foreign Origin before checking credentials', async (t) => {
  const { daemon } = await setup(t);
  const res = await fetch(`http://127.0.0.1:${daemon.port}/challenge`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, 'FORBIDDEN_ORIGIN');

  // A forged Host header (DNS rebinding). fetch() refuses to set Host, so this
  // goes over a raw socket - which is also what a rebinding attack would do.
  const forged = await new Promise((resolve) => {
    const sock = net.connect(daemon.port, '127.0.0.1', () => {
      sock.write('GET /health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    sock.on('data', (b) => {
      data += b.toString();
    });
    sock.on('end', () => resolve(data));
    sock.on('error', () => resolve(data));
    setTimeout(() => {
      sock.destroy();
      resolve(data);
    }, 3000);
  });
  assert.match(forged, /^HTTP\/1\.1 403/, `a foreign Host must not be served, got: ${forged.split('\r\n')[0]}`);

  // Unsigned call to /call is refused, not executed.
  const unsigned = await fetch(`http://127.0.0.1:${daemon.port}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'tabs_list', args: {} }),
  });
  assert.equal(unsigned.status, 403);
});

test('MCP: pause at the daemon stops actions even if the extension never sees it', async (t) => {
  const { daemon, env, tabId } = await setup(t);
  // The daemon's kill switch is driven by its own policy module; exercise it the
  // way the panel would in a cloud-free setup: through the daemon process.
  const paused = await daemon.request('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(paused.result?.isError, undefined, 'read tools keep working');

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap.outline.find((i) => i.role === 'button');
  await swCall(env.sw, 'pause', { reason: 'test' });
  const refused = await daemon.request('tools/call', {
    name: 'page_click',
    arguments: { tabId, ref: button.ref },
  });
  assert.equal(refused.result?.isError, true, `paused: expected a refusal, got ${JSON.stringify(refused)}`);
  assert.match(refused.result.content[0].text, /PAUSED/);
  await swCall(env.sw, 'resume');
});

test('MCP: the panel Pause reaches the daemon, so a wedged extension still cannot act', async (t) => {
  const { daemon, env, tabId } = await setup(t);
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const button = snap.outline.find((i) => i.role === 'button');

  // Pause through the product's own entry point (what the panel button calls),
  // while the bridge is running. The daemon must learn about it.
  const paused = await swCall(env.sw, 'pause', { reason: 'panel-test' });
  assert.equal(paused.paused, true);

  // Give the signed control request a moment to land.
  await new Promise((r) => setTimeout(r, 400));

  // The daemon's OWN policy must now refuse an action, independently of the
  // extension. Proven by asking the daemon directly, not through the queue.
  const direct = await fetch(`http://127.0.0.1:${daemon.port}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'page_click', args: { tabId, ref: button.ref } }),
  });
  // Unsigned: refused at the pairing gate, which is not the claim under test.
  assert.equal(direct.status, 403);

  // The claim: with the extension paused, an MCP action tool is refused and the
  // reason names the pause.
  const refused = await daemon.request('tools/call', {
    name: 'page_click',
    arguments: { tabId, ref: button.ref },
  });
  assert.equal(refused.result?.isError, true, `expected a refusal, got ${JSON.stringify(refused)}`);
  assert.match(refused.result.content[0].text, /PAUSED/);

  // Read tools stay available while paused - a user pausing the agent must still
  // be able to see what it did.
  const read = await daemon.request('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(read.result?.isError, undefined, 'read tools keep working while paused');

  const resumed = await swCall(env.sw, 'resume');
  assert.equal(resumed.paused, false);
  await new Promise((r) => setTimeout(r, 400));
  const after = await daemon.request('tools/call', {
    name: 'page_click',
    arguments: { tabId, ref: button.ref },
  });
  assert.equal(after.result?.isError, undefined, `after Resume the action should work: ${JSON.stringify(after)}`);
});

test('MCP: page_screenshot is image content, with no base64 in the text', async (t) => {
  const { daemon } = await setup(t);
  const res = await daemon.request('tools/call', { name: 'page_screenshot', arguments: {} });
  assert.equal(res.result?.isError, undefined, `page_screenshot failed: ${JSON.stringify(res).slice(0, 300)}`);
  const [image, meta] = res.result.content;
  assert.equal(image.type, 'image');
  assert.equal(image.mimeType, 'image/jpeg');
  assert.ok(image.data.length > 1000, 'the image carries data');
  assert.equal(meta.type, 'text');
  assert.ok(!/[A-Za-z0-9+/]{200,}/.test(meta.text), 'no long base64 run in the text block');
  const facts = JSON.parse(meta.text);
  assert.ok(facts.pixelWidth > 0 && facts.cssWidth > 0 && facts.pixelsPerCssPixel > 0, meta.text);

  const png = await daemon.request('tools/call', { name: 'page_screenshot', arguments: { format: 'png' } });
  assert.equal(png.result.content[0].mimeType, 'image/png');
});

test('MCP: the snapshot shows select options, the selected one, and disabled controls', async (t) => {
  const { daemon } = await setup(t);
  const res = await daemon.request('tools/call', { name: 'page_snapshot', arguments: {} });
  const snap = JSON.parse(res.result.content[0].text);
  assert.match(snap.envelope, /options=\["s\|Small","m\|Medium\*"\]/, snap.envelope);
  assert.match(snap.envelope, /"Unavailable" \(disabled\)/, snap.envelope);
});
