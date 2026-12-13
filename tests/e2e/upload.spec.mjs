// G-Upload - attaching a local file, and the floor under what may be attached.
//
// The OS picker cannot be driven from here, so the product fills the input directly.
// That makes two things worth proving, and the second is the one that matters:
//   1. the page receives real File objects, with the right names and sizes;
//   2. paths inside a credential store are refused before anything is attached - the
//      pairing secret is a file on this disk, and a page that can read it can sign
//      bridge calls.
//
// A file input is usually hidden behind a styled button, so this also pins why the
// tool takes a selector: the hidden input is listed in the outline but with ref null,
// so page_click and friends cannot reach it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>upload page</title>
<style>body{margin:16px;font:14px system-ui}#real{display:none}
#report{position:absolute;left:16px;top:180px}</style></head><body>
<h1>upload page</h1>
<label for="real">Choose a file</label>
<input id="real" type="file" multiple>
<!-- GitHub's uploader: reads the File, then clears the input. A read-back that
     demands the files still be there calls this a failure while it worked. -->
<input id="clearing" type="file">
<div id="report">no files</div>
<script>
  const clearing = document.getElementById('clearing');
  window.__clearingSeen = null;
  clearing.addEventListener('change', () => {
    window.__clearingSeen = clearing.files ? clearing.files.length : 0;
    clearing.value = '';
  });
  const input = document.getElementById('real');
  input.addEventListener('change', () => {
    const names = [...input.files].map((f) => f.name + ':' + f.size);
    document.getElementById('report').textContent = 'files ' + names.join(',');
  });
</script></body></html>`;

test('G-Upload: page_upload fills a hidden file input, and refuses credential paths', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-upload-'));
  const file = path.join(tmp, 'avatar.png');
  const payload = Buffer.from('not really a png, but a real file on disk');
  fs.writeFileSync(file, payload);

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  assert.ok(tabId, 'the extension sees the tab');
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  // The input is display:none, so it is not in the snapshot outline at all.
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const fileInputs = snap.outline.filter((i) => i.tag === 'input');
  assert.equal(fileInputs.length, 2, 'both file inputs are listed, so the agent can see they exist');
  assert.equal(fileInputs.length, 2, 'both file inputs are listed, so the agent can see they exist');

  // Measured, not assumed: a hidden file input is listed with ref null, so no
  // ref-taking tool can reach it - that is why this tool takes a selector. A visible
  // one does get a ref, and clicking it would open the OS picker, which is exactly
  // what page_upload exists to avoid.
  const hiddenInput = fileInputs.find((i) => i.form?.id === 'real');
  const visibleInput = fileInputs.find((i) => i.form?.id === 'clearing');
  assert.equal(hiddenInput.hidden, true);
  assert.equal(hiddenInput.ref, null, 'a hidden file input has no ref');
  assert.equal(visibleInput.hidden, false);
  assert.ok(visibleInput.ref, 'a visible file input does get a ref');

  // The floor: a path inside the pairing secret's directory never reaches the page.
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, paths: [path.join(os.homedir(), '.browser-agent-shell', 'secret')] }),
    /credential store/i,
    'a path inside ~/.browser-agent-shell is refused',
  );
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, paths: [path.join(os.homedir(), '.ssh', 'id_ed25519')] }),
    /credential store|private key/i,
    'a private key is refused',
  );
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, paths: ['relative/path.png'] }),
    /absolute/i,
    'a relative path is refused rather than resolved against some guess',
  );

  // A selector that matches a non-file element is refused, not silently ignored.
  await assert.rejects(
    () => swCall(env.sw, 'pageUpload', { tabId, selector: 'h1', paths: [file] }),
    /not a file input/i,
    'a non-file element is refused by name',
  );

  const result = await swCall(env.sw, 'pageUpload', { tabId, selector: '#real', paths: [file] });
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(result.files[0].name, 'avatar.png');
  assert.equal(result.files[0].size, payload.length, 'the page sees the real byte length');
  assert.equal(result.multiple, true, 'the input is reported as accepting several files');

  // And the page agreed: its own change handler ran.
  const report = await page.evaluate(() => document.getElementById('report').textContent);
  assert.equal(report, `files avatar.png:${payload.length}`, 'the page fired change with the file attached');

  // The page that clears its input after reading it - GitHub's behaviour, measured -
  // must still be reported as delivered, and must say so.
  const cleared = await swCall(env.sw, 'pageUpload', { tabId, selector: '#clearing', paths: [file] });
  assert.equal(cleared.ok, true, 'a page that clears its input on change is still a delivered upload');
  assert.equal(cleared.consumedByPage, true, 'and the result says the page consumed the files');
  assert.equal(cleared.changeEvent?.fired, true, 'the change event is the evidence, not the leftover files');
  const seen = await page.evaluate(() => window.__clearingSeen);
  assert.equal(seen, 1, "the page's own change handler saw one file");

  console.log('G-Upload:', JSON.stringify({ files: result.files, report, consumedByPage: cleared.consumedByPage }));
});
