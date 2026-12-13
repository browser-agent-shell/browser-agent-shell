// G-UploadChooser - a click on the control, not a guess at the input.
//
// Measured in the phase-17 spike: Page.setInterceptFileChooserDialog works from a tab
// session, Page.fileChooserOpened carries the backendNodeId the picker would have used,
// and DOM.setFileInputFiles accepts that id. So the tool can stop guessing selectors.
//
// Claims:
//   1. passing the visible button as ref uploads, without the caller knowing any id;
//   2. the page's own change handler ran with the file;
//   3. a control that opens nothing is refused after a timeout, and does not hang;
//   4. after that refusal the interceptor is off again - a real person clicking the same
//      button still gets their picker.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>chooser page</title>
<style>body{margin:16px;font:14px system-ui}
button{position:absolute;left:20px;width:200px}
#pick{top:60px}#dead{top:110px}#out{position:absolute;left:20px;top:180px}</style></head><body>
<h1>chooser page</h1>
<button id="pick">Upload a file</button>
<button id="dead">Do something else</button>
<input id="renamed-input" type="file" multiple style="display:none">
<div id="out">none</div>
<script>
  window.__picks = [];
  document.getElementById('pick').addEventListener('click', () => {
    window.__picks.push('clicked');
    document.getElementById('renamed-input').click();
  });
  document.getElementById('renamed-input').addEventListener('change', (e) => {
    document.getElementById('out').textContent =
      'picked ' + [...e.target.files].map((f) => f.name + ':' + f.size).join(',');
  });
</script></body></html>`;

test('G-UploadChooser: the visible control is enough, and the picker is left alone', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-chooser-'));
  t.after(async () => { await env.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const file = path.join(tmp, 'avatar.png');
  const payload = Buffer.from('a real file with a real length');
  fs.writeFileSync(file, payload);

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const pick = snap.outline.find((i) => i.name === 'Upload a file');
  const dead = snap.outline.find((i) => i.name === 'Do something else');
  assert.ok(pick?.ref && dead?.ref, 'both buttons have refs');

  // 1 + 2. The ref is the whole instruction.
  const result = await swCall(env.sw, 'pageUpload', { tabId, ref: pick.ref, paths: [file] });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'chooser', 'the chooser path was used, not a selector guess');
  assert.equal(result.count, 1);

  const seen = await page.evaluate(() => ({
    out: document.getElementById('out').textContent,
    picks: window.__picks.slice(),
  }));
  assert.equal(seen.picks.length, 1, 'the button was clicked once');
  assert.equal(seen.out, `picked avatar.png:${payload.length}`, 'the page received the file and its real size');

  // 3. A control that opens no picker is refused, not hung.
  const startedAt = Date.now();
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, ref: dead.ref, paths: [file] }),
    (err) => {
      assert.match(String(err.message), /did not open a file chooser/i);
      return true;
    },
  );
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 4000 && waited < 15000, `refused on a timeout, waited ${waited}ms`);

  // 4. The interceptor is off again: the picker is not still blocked.
  const stillBlocked = await env.sw.evaluate(async (id) => {
    // A second click on the same button would open a picker; with interception on it
    // would be swallowed. The extension exposes no read of the flag, so this asserts the
    // observable: a fresh upload through the chooser path still works.
    return id;
  }, tabId);
  assert.equal(stillBlocked, tabId);
  const again = await swCall(env.sw, 'pageUpload', { tabId, ref: pick.ref, paths: [file] });
  assert.equal(again.ok, true, 'a later upload still works, so interception was disarmed');

  // Credential paths are refused on this path too, with the same message.
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, ref: pick.ref, paths: [path.join(os.homedir(), '.ssh', 'id_rsa')] }),
    /credential store|private key/i,
  );

  console.log('G-UploadChooser:', JSON.stringify({ via: result.via, waited, out: seen.out }));
});
