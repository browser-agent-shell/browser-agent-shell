// Spike for phase 18: can a tab-attached debugger set download behavior?
//
// The daemon decides where a download goes (not the agent), but the extension is the only
// side with a debugger session. Two questions, measured before building:
//   1. does Browser.setDownloadBehavior reach Chrome from a session attached to a tab?
//   2. do Browser.downloadWillBegin / Browser.downloadProgress events arrive on that
//      session, or only on a browser-level one?
//
// Three outcomes and what each means for the design:
//   command ok + events ok   -> the extension reports the finished file
//   command ok + events no   -> the daemon watches the directory instead
//   command fails            -> Page.setDownloadBehavior (deprecated, tab-scoped), same
//                               daemon-side watching
//
// The daemon-side directory watch is always possible, because the daemon owns the
// filesystem and the download path, so this phase does not depend on the spike passing.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchWithExtension, swCall } from './_harness.mjs';

test('spike: Browser.setDownloadBehavior from a tab session', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-dl-spike-'));
  const downloadDir = path.join(tmp, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });

  const body = Buffer.from('%PDF-1.4\n' + 'x'.repeat(2000));
  const server = http.createServer((req, res) => {
    if (req.url === '/file') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="report.pdf"',
        'content-length': String(body.length),
      });
      res.end(body);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>dl</title><a id="go" href="/file" download>Download</a>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const env = await launchWithExtension();
  t.after(async () => {
    await env.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(origin);
  const tabId = await env.sw.evaluate(async (o) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(o))?.id ?? null;
  }, origin);
  await swCall(env.sw, 'grant', origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const command = await env.sw.evaluate(async ([id, dir]) => {
    const out = { browser: null, page: null, events: [] };
    // Listen on the session we have, and record anything download-shaped.
    globalThis.__dlEvents = [];
    if (!globalThis.__dlListener) {
      globalThis.__dlListener = (source, method, params) => {
        if (method.startsWith('Browser.download') || method.startsWith('Page.download')) {
          globalThis.__dlEvents.push({ method, params });
        }
      };
      chrome.debugger.onEvent.addListener(globalThis.__dlListener);
    }
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: dir,
        eventsEnabled: true,
      });
      out.browser = 'ok';
    } catch (err) {
      out.browser = String(err?.message ?? err);
    }
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: dir,
      });
      out.page = 'ok';
    } catch (err) {
      out.page = String(err?.message ?? err);
    }
    return out;
  }, [tabId, downloadDir]);
  console.log('SPIKE download behavior:', JSON.stringify(command));

  // Click the link and wait for the file to appear.
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const link = snap.outline.find((i) => i.name === 'Download' || i.tag === 'a');
  assert.ok(link?.ref, 'the download link is in the outline');
  await swCall(env.sw, 'pageClick', { tabId, ref: link.ref });

  let files = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    files = fs.readdirSync(downloadDir).filter((f) => !f.endsWith('.crdownload'));
    if (files.length) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const events = await env.sw.evaluate(async () => globalThis.__dlEvents ?? []);
  console.log('SPIKE download dir files:', JSON.stringify(files));
  console.log('SPIKE download events:', JSON.stringify(events));

  if (files.length) {
    const size = fs.statSync(path.join(downloadDir, files[0])).size;
    console.log('SPIKE downloaded size:', size, 'expected', body.length);
  }
  assert.ok(files.length > 0 || events.length > 0, 'either the file or an event shows the download happened');
});
