// G-HitTarget - a click must hit the thing it names.
//
// Found by probing a real page: two links stacked at the same position (the real-world shape
// is a sticky bar, a cookie banner, or a nav item drawn over content). page_click dispatched at
// the centre of the lower link, reported "clicked <lower link>", and the upper element
// received the click. The coordinate was right; the report was wrong.
//
// Claims:
//   1. an element covered everywhere is refused, and the message names what covers it;
//   1b. an element covered only in part is still clicked - at a point that reaches it, because a
//      refusal that blocks a working click is its own kind of wrong (measured on Wikipedia);
//
//   2. clicking the covering element by coordinate is still possible - that is a choice, not an
//      accident;
//   3. an ordinary click is not refused (no false positives);
//   4. a decorative overlay with pointer-events:none does not trip it, because elementFromPoint
//      never returns such an element.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>hit target</title>
<style>body{margin:0;font:14px system-ui}
button{position:absolute;left:40px;width:200px;height:40px}
#under{top:100px;background:#ddd}
#over{top:100px;background:#f90;z-index:2}
#normal{top:220px;background:#9f9}
#partly{top:420px;height:60px;background:#fee}
#strip{position:absolute;left:20px;top:420px;width:260px;height:24px;background:#333;z-index:3}
#veiled{top:300px;background:#ccf}
#veil{position:absolute;left:30px;top:290px;width:220px;height:60px;background:rgba(0,0,0,.2);z-index:5;pointer-events:none}
#log{position:absolute;left:40px;top:420px}</style></head><body>
<button id="under">Underneath</button>
<button id="over">On top</button>
<button id="normal">Alone</button>
<button id="veiled">Behind a veil</button>
<button id="partly">Partly covered</button>
<input id="covered-field" aria-label="Covered field" style="position:absolute;left:40px;top:520px;width:200px">
<div id="field-overlay" style="position:absolute;left:30px;top:512px;width:230px;height:44px;background:rgba(255,0,0,.25);z-index:6"></div>
<input id="open-field" aria-label="Open field" style="position:absolute;left:40px;top:600px;width:200px">
<div id="strip"></div>
<div id="veil"></div>
<div id="log">log</div>
<script>
  for (const id of ['under','over','normal','veiled','partly']) {
    document.getElementById(id).addEventListener('click', () => {
      document.getElementById('log').textContent += ' | clicked:' + id;
    });
  }
</script></body></html>`;

test('G-HitTarget: a covered click is refused, and a clear one is not', async (t) => {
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

  // 1. Covered: refused, and the refusal says what is in the way.
  await assert.rejects(
    () => swCall(env.sw, 'pageClick', { tabId, ref: byName('Underneath').ref }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /covered/i, `says it is covered: ${message}`);
      assert.match(message, /On top|button/i, 'names the covering element');
      return true;
    },
  );
  const untouched = await page.evaluate(() => document.getElementById('log').textContent);
  assert.equal(untouched, 'log', 'nothing was clicked at all');

  // 2. Clicking the covering element by coordinate is a deliberate act, and works.
  const overBox = byName('On top').box;
  await swCall(env.sw, 'pageClick', { tabId, x: overBox.x + overBox.w / 2, y: overBox.y + overBox.h / 2 });
  const afterOver = await page.evaluate(() => document.getElementById('log').textContent);
  assert.match(afterOver, /clicked:over/, 'the coordinate click reached the element on top');

  // 3. An uncovered element is not refused.
  await swCall(env.sw, 'pageClick', { tabId, ref: byName('Alone').ref });
  const afterNormal = await page.evaluate(() => document.getElementById('log').textContent);
  assert.match(afterNormal, /clicked:normal/, 'the ordinary click worked');

  // 4. A veil with pointer-events:none is invisible to the hit test, so the click goes through.
  await swCall(env.sw, 'pageClick', { tabId, ref: byName('Behind a veil').ref });
  const afterVeiled = await page.evaluate(() => document.getElementById('log').textContent);
  assert.match(afterVeiled, /clicked:veiled/, 'a decorative overlay does not block the click');

  // 6. Typing into a covered field: refused, because the click would land on the overlay and
  // nothing would be typed - measured as ok:true with an empty field before this check existed.
  const coveredField = snap.outline.find((i) => i.form?.id === 'covered-field');
  assert.ok(coveredField?.ref, 'the covered input has a ref');
  await assert.rejects(
    () => swCall(env.sw, 'pageType', { tabId, ref: coveredField.ref, text: 'should not land' }),
    (err) => {
      assert.match(String(err.message), /covered/i, 'refused with the reason');
      return true;
    },
  );
  const fieldValue = await page.evaluate(() => document.getElementById('covered-field').value);
  assert.equal(fieldValue, '', 'nothing was typed into a field nobody can click');

  // 7. And an uncovered field still types, so the check is not a blanket refusal.
  const openField = snap.outline.find((i) => i.form?.id === 'open-field');
  await swCall(env.sw, 'pageType', { tabId, ref: openField.ref, text: 'typed here' });
  const openValue = await page.evaluate(() => document.getElementById('open-field').value);
  assert.equal(openValue, 'typed here', 'the ordinary field received the text');

  // 5. Covered only in part: still clickable, and the click goes to the element the caller named.
  await swCall(env.sw, 'pageClick', { tabId, ref: byName('Partly covered').ref });
  const afterPartly = await page.evaluate(() => document.getElementById('log').textContent);
  assert.match(afterPartly, /clicked:partly/,
    'an element covered at the top is clicked lower down rather than refused (measured on Wikipedia)');

  console.log('G-HitTarget:', JSON.stringify({ over: afterOver.trim(), normal: afterNormal.trim() }));
});
