// Spike for phase 17: are the two file-side CDP paths reachable from a tab session?
//
// Both are documented, neither is proven here. This measures them before anything is
// built on top:
//   1. Page.setInterceptFileChooserDialog + Page.fileChooserOpened, so a click on the
//      visible button reveals the input the picker would have used;
//   2. Input.dispatchDragEvent with DragData.files, so a dropzone with no input at all
//      can receive a real file.
//
// The answer decides the design. If 1 works, page_upload stops guessing selectors. If 2
// works, page_drop_files is trusted input; if it does not, the fallback is a synthetic
// DataTransfer from a temporary input, and the tool must say so.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>file spike</title>
<style>body{margin:16px;font:14px system-ui}
#pick{position:absolute;left:20px;top:60px}
#hidden{display:none}
#zone{position:absolute;left:20px;top:130px;width:260px;height:120px;border:2px dashed #999;padding:8px}
#log{position:absolute;left:20px;top:280px}</style></head><body>
<h1>file spike</h1>
<button id="pick">Choose a file</button>
<input id="hidden" type="file" multiple>
<div id="zone">drop here</div>
<div id="log">log</div>
<script>
  const log = (m) => { document.getElementById('log').textContent += ' | ' + m; };
  window.__dropped = [];
  document.getElementById('pick').addEventListener('click', () => {
    document.getElementById('hidden').click();
  });
  for (const ev of ['dragenter','dragover','drop']) {
    document.getElementById('zone').addEventListener(ev, (e) => {
      e.preventDefault();
      const n = e.dataTransfer?.files?.length ?? 0;
      const types = [...(e.dataTransfer?.types ?? [])].join('+');
      window.__dropped.push(ev + ':' + n + ':[' + types + ']');
      log(ev + ':' + n + ':[' + types + ']');
    });
  }
</script></body></html>`;

test('spike: file chooser intercept and drag with files', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-spike-'));
  t.after(async () => { await env.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const file = path.join(tmp, 'spike.txt');
  fs.writeFileSync(file, 'spike payload');

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const pick = snap.outline.find((i) => i.name === 'Choose a file');
  const zone = snap.outline.find((i) => /drop here/.test(i.name ?? ''));
  // The dropzone is a plain div: it has no role, so no ref. Coordinates are fixed by
  // the fixture's CSS (left 20, top 130, 260x120), centre 150x190.
  const zonePoint = { x: 150, y: 190 };

  // ── 1. file chooser intercept ────────────────────────────────────────────
  const chooser = await page.evaluate(async () => {
    // Runs in the page, but the CDP work has to go through the extension's debugger
    // session, which a page cannot reach. So this only arms a probe: the test drives
    // CDP through the service worker below.
    return true;
  });
  assert.equal(chooser, true);

  const intercept = await env.sw.evaluate(async () => {
    const out = { supported: false, opened: null, error: null };
    try {
      await chrome.debugger.sendCommand({ tabId: undefined }, 'Page.enable');
    } catch (err) {
      out.error = String(err?.message ?? err);
    }
    return out;
  });
  console.log('SPIKE intercept probe placeholder:', JSON.stringify(intercept));

  // The real measurement: dispatch a click through the product, with the interceptor
  // armed by the extension. The extension exposes no tool for that yet, so this uses
  // the debugger directly on the target tab.
  const armed = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((tb) => (tb.url ?? '').startsWith(origin));
    if (!tab) return { ok: false, reason: 'no-tab' };
    try {
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.enable');
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.setInterceptFileChooserDialog', { enabled: true });
      return { ok: true, tabId: tab.id };
    } catch (err) {
      return { ok: false, reason: String(err?.message ?? err) };
    }
  }, server.origin);
  console.log('SPIKE armed:', JSON.stringify(armed));

  if (armed.ok && pick?.ref) {
    // Listen for the event before clicking.
    await env.sw.evaluate(async (tabIdArg) => {
      globalThis.__spikeChooser = null;
      if (!globalThis.__spikeListener) {
        globalThis.__spikeListener = (source, method, params) => {
          if (method === 'Page.fileChooserOpened') globalThis.__spikeChooser = params;
        };
        chrome.debugger.onEvent.addListener(globalThis.__spikeListener);
      }
      return tabIdArg;
    }, armed.tabId);

    await swCall(env.sw, 'pageClick', { tabId, ref: pick.ref });
    await new Promise((r) => setTimeout(r, 1500));

    const event = await env.sw.evaluate(async () => globalThis.__spikeChooser);
    console.log('SPIKE fileChooserOpened:', JSON.stringify(event));

    if (event?.backendNodeId) {
      const attach = await env.sw.evaluate(async ([id, node, file]) => {
        try {
          await chrome.debugger.sendCommand({ tabId: id }, 'DOM.setFileInputFiles', {
            files: [file],
            backendNodeId: node,
          });
          return { ok: true };
        } catch (err) {
          return { ok: false, reason: String(err?.message ?? err) };
        }
      }, [armed.tabId, event.backendNodeId, file]);
      console.log('SPIKE setFileInputFiles(backendNodeId):', JSON.stringify(attach));
      const got = await page.evaluate(() => document.getElementById('hidden').files.length);
      console.log('SPIKE input files after chooser path:', got);
    }

    await env.sw.evaluate(async (id) => {
      await chrome.debugger.sendCommand({ tabId: id }, 'Page.setInterceptFileChooserDialog', { enabled: false })
        .catch(() => {});
      return true;
    }, armed.tabId);
  }

  // ── 2. drag with DragData.files ─────────────────────────────────────────
  {
    const drag = await env.sw.evaluate(async ([id, data]) => {
      const out = { enter: null, over: null, drop: null };
      const base = { items: [], files: [data.file], dragOperationsMask: 1 };
      try {
        await chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchDragEvent', {
          type: 'dragEnter', x: data.x, y: data.y, data: base,
        });
        out.enter = 'ok';
      } catch (err) { out.enter = String(err?.message ?? err); }
      try {
        await chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchDragEvent', {
          type: 'dragOver', x: data.x, y: data.y, data: base,
        });
        out.over = 'ok';
      } catch (err) { out.over = String(err?.message ?? err); }
      try {
        await chrome.debugger.sendCommand({ tabId: id }, 'Input.dispatchDragEvent', {
          type: 'drop', x: data.x, y: data.y, data: base,
        });
        out.drop = 'ok';
      } catch (err) { out.drop = String(err?.message ?? err); }
      return out;
    }, [tabId, { file, x: zonePoint.x, y: zonePoint.y }]);
    console.log('SPIKE dispatchDragEvent:', JSON.stringify(drag));
    await new Promise((r) => setTimeout(r, 800));
    const dropped = await page.evaluate(() => ({ events: window.__dropped, log: document.getElementById('log').textContent }));
    console.log('SPIKE dropzone saw:', JSON.stringify(dropped));
  }
});
