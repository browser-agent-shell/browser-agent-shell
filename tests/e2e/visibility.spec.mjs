// G-Visible - an element nobody can see must not be handed a ref.
//
// Found on Wikipedia: the collapsed left nav holds links that are laid out but have
// visibility:hidden. They reached the outline with refs, because they have a box - and the
// walker measured checkVisibility() and then ignored it. 151 rows on that one page were
// clickable only in the agent's imagination: elementFromPoint at their centre returned the
// banner behind them, so a click there went somewhere else.
//
// Claims:
//   1. visibility:hidden with a real box → listed, marked hidden, no ref;
//   2. opacity:0 → the same;
//   3. a visible element keeps its ref (no over-correction); a display:none one is listed without
//      a ref, which is the existing rule for elements with no box;
//   4. the diagnostics count what was skipped, so a page that hides half itself says so.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>visible</title>
<style>body{margin:0;font:14px system-ui}
button{position:absolute;left:40px;width:220px;height:40px}
#shown{top:80px}
#invisible{top:140px;visibility:hidden}
#transparent{top:200px;opacity:0}
#gone{top:260px;display:none}</style></head><body>
<button id="shown">Visible button</button>
<button id="invisible">Invisible button</button>
<button id="transparent">Transparent button</button>
<button id="gone">Removed button</button>
</body></html>`;

test('G-Visible: only elements a person can see get a ref', async (t) => {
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
  const byName = (n) => snap.outline.find((i) => i.name === n);

  // 1 and 2: laid out but invisible → no ref, flagged.
  for (const name of ['Invisible button', 'Transparent button']) {
    const row = byName(name);
    assert.ok(row, `${name} is still listed, so the agent knows it exists`);
    assert.equal(row.hidden, true, `${name} is marked hidden`);
    assert.equal(row.ref, null, `${name} has no ref`);
  }

  // 3: the visible one is untouched.
  const shown = byName('Visible button');
  assert.ok(shown?.ref, 'the visible button has a ref');
  assert.equal(shown.hidden, false);

  // A display:none button has no box. It stays in the outline on purpose - the agent should know
  // it exists - but with no ref, like the invisible ones.
  const removed = byName('Removed button');
  assert.ok(removed, 'a display:none element is still listed, so the agent knows it exists');
  assert.equal(removed.ref, null, 'and it has no ref');
  assert.equal(removed.hidden, true, 'and it is flagged hidden');

  // 4: the skip is counted, so a page that hides a lot says so in diagnostics.
  const notVisible = snap.diagnostics?.skipped?.notVisible ?? 0;
  assert.ok(notVisible >= 2, `hidden-but-laid-out elements are counted: ${notVisible}`);

  // And a click at the invisible one's coordinates reaches the visible one behind it - which is
  // exactly why handing out a ref would have been a lie.
  const hit = await page.evaluate(() => {
    const el = document.elementFromPoint(150, 160);
    return el ? el.id || el.tagName : null;
  });
  assert.notEqual(hit, 'invisible', 'elementFromPoint never returns a visibility:hidden element');

  console.log('G-Visible:', JSON.stringify({ notVisible, hitBackdrop: hit }));
});
