// G-DropFiles - a dropzone with no file input at all.
//
// Measured in the phase-17 spike: Input.dispatchDragEvent with DragData.files produces a
// real drag - the page sees dataTransfer.types containing "Files" on dragenter and
// dragover (with zero files, as a real drag does), and the files themselves on drop.
// So the upload path for a dropzone-only uploader is trusted input, not a synthesised
// DataTransfer, and the page's own validation runs normally.
//
// Claims:
//   1. the drop lands, with the right file count and size;
//   2. the page's MIME validation still runs - a rejected type is reported as rejected,
//      not as a success;
//   3. a point with nothing that accepts files is refused, and says so;
//   4. credential paths are refused by the same rule as page_upload.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>drop page</title>
<style>body{margin:16px;font:14px system-ui}
#zone{position:absolute;left:20px;top:70px;width:300px;height:140px;border:2px dashed #777;padding:8px}
#out{position:absolute;left:20px;top:250px}
#plain{position:absolute;left:20px;top:300px;width:200px;height:60px;background:#eee}</style></head><body>
<h1>drop page</h1>
<div id="zone">Drop a PNG here</div>
<div id="out">none</div>
<div id="plain">not a dropzone</div>
<script>
  window.__seen = [];
  const zone = document.getElementById('zone');
  for (const ev of ['dragenter', 'dragover', 'drop']) {
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      window.__seen.push(ev + ':' + (e.dataTransfer?.files?.length ?? 0));
    });
  }
  zone.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    const ok = files.every((f) => f.type === 'image/png');
    document.getElementById('out').textContent = ok
      ? 'accepted ' + files.map((f) => f.name + ':' + f.size).join(',')
      : 'rejected ' + files.map((f) => f.type || 'unknown').join(',');
  });
</script></body></html>`;

test('G-DropFiles: a dropzone-only uploader receives the files', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-drop-'));
  t.after(async () => { await env.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  // A real 1x1 PNG, so the page's own MIME check has something true to inspect.
  const png = path.join(tmp, 'dot.png');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(png, pngBytes);
  const notPng = path.join(tmp, 'notes.txt');
  fs.writeFileSync(notPng, 'plain text');

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // The dropzone is a plain div: no role, so no ref. Coordinates come from its CSS box
  // (left 20, top 70, 300x140 -> centre 170, 140).
  const point = { x: 170, y: 140 };

  // 1. The drop lands with the file, and the page's handler sees a real size.
  const result = await swCall(env.sw, 'pageDropFiles', { tabId, x: point.x, y: point.y, paths: [png] });
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.ok(result.types.includes('Files'), `dataTransfer advertised Files: ${JSON.stringify(result.types)}`);
  let out = await page.evaluate(() => document.getElementById('out').textContent);
  assert.equal(out, `accepted dot.png:${pngBytes.length}`, 'the page accepted the file and read its size');
  const events = await page.evaluate(() => window.__seen.slice());
  assert.ok(events.includes('drop:1'), `the page saw a drop with one file: ${JSON.stringify(events)}`);
  assert.ok(events.some((e) => e.startsWith('dragenter:')), 'and a dragenter before it, as a real drag has');

  // 2. The page's own validation is not bypassed: a non-PNG is rejected by the page.
  await swCall(env.sw, 'pageDropFiles', { tabId, x: point.x, y: point.y, paths: [notPng] });
  out = await page.evaluate(() => document.getElementById('out').textContent);
  assert.match(out, /^rejected/, `the page refused the type and said so: ${out}`);

  // 3. A point with no drop handler is refused, naming the point.
  await assert.rejects(
    () => swCall(env.sw, 'pageDropFiles', { tabId, x: 60, y: 330, paths: [png] }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /did not reach a handler|no drop event/i);
      assert.match(message, /60|330/, 'names the point it tried');
      return true;
    },
  );

  // 4. The credential floor is shared with page_upload.
  await assert.rejects(
    () => swCall(env.sw, 'pageDropFiles', { tabId, x: point.x, y: point.y, paths: [path.join(os.homedir(), '.browser-agent-shell', 'secret')] }),
    /credential store/i,
  );

  // Never a relative path.
  await assert.rejects(
    () => swCall(env.sw, 'pageDropFiles', { tabId, x: point.x, y: point.y, paths: ['relative.png'] }),
    /absolute/i,
  );

  console.log('G-DropFiles:', JSON.stringify({ count: result.count, types: result.types, target: result.target }));
});
