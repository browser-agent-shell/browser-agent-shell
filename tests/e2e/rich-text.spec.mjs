// G-RichText - a contenteditable that declares no role is still an editor.
//
// Measured before this phase: <div contenteditable="true"> with no role and no
// aria-label did not appear in the outline at all. The walker emits an element when it
// has an interactive tag or an ARIA role, and a bare contenteditable has neither - so
// the agent was blind to older editors even though page_type can already type into
// them (walker.js has a contenteditable branch in clearField).
//
// Claims:
//   1. a role-less contenteditable appears as a textbox with a ref;
//   2. typing into it puts text in the document;
//   3. an explicitly labelled editor keeps reading as before (no regression);
//   4. a contenteditable="false" child inside an editor does not steal the ref.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>rich text</title>
<style>body{margin:16px;font:14px system-ui}
.box{position:absolute;left:20px;width:320px;height:70px;border:1px solid #999;padding:6px}
#bare{top:60px}#labelled{top:150px}#mixed{top:240px}</style></head><body>
<h1>rich text</h1>
<div id="bare" class="box" contenteditable="true"></div>
<div id="labelled" class="box" contenteditable="true" role="textbox" aria-label="Note"></div>
<div id="mixed" class="box" contenteditable="true">
  <span contenteditable="false" id="chip">@mention</span>
</div>
</body></html>`;

test('G-RichText: a role-less contenteditable is visible and typeable', async (t) => {
  const server = await startServer(PAGE);
  const env = await launchWithExtension();
  t.after(async () => { await env.close(); await server.close(); });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);

  const page = await env.newPage(server.url);
  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const editors = snap.outline.filter((i) => i.form?.contentEditable === true);

  // 1. The bare editor is present as a textbox.
  const bare = editors.find((i) => i.form?.id === 'bare');
  assert.ok(bare, `the role-less contenteditable is in the outline (saw ${JSON.stringify(editors.map((e) => e.form?.id))})`);
  assert.equal(bare.role, 'textbox', 'and it reads as a textbox');
  assert.ok(bare.ref, 'with a ref, so an action can reach it');

  // 2. Typing reaches the document.
  await swCall(env.sw, 'pageType', { tabId, ref: bare.ref, text: 'hello bare editor' });
  const typed = await page.evaluate(() => document.getElementById('bare').textContent.trim());
  assert.equal(typed, 'hello bare editor', 'text landed in the role-less editor');

  // 3. A labelled editor is unchanged.
  const labelled = editors.find((i) => i.form?.id === 'labelled');
  assert.ok(labelled?.ref, 'the labelled editor still has a ref');
  assert.equal(labelled.name, 'Note', 'and still uses its aria-label as the name');

  // 4. The contenteditable=false chip inside an editor is not the editor.
  // The chip inside #mixed is contenteditable="false". The row that carries its text is
  // #mixed itself - the editor speaks for its subtree - so what matters is that no
  // separate field is reported for the chip.
  const mixedFields = snap.outline.filter((i) => i.form && String(i.name).includes('@mention') && i.form.id !== 'mixed');
  assert.deepEqual(mixedFields, [], 'a contenteditable=false chip is not reported as its own field');
  const mixed = editors.find((i) => i.form?.id === 'mixed');
  assert.ok(mixed?.ref, 'the editor that contains the chip is still reachable');

  console.log('G-RichText:', JSON.stringify({ editors: editors.map((e) => e.form?.id), bareRole: bare.role }));
});
