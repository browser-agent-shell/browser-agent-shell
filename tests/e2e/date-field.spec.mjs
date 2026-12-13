// G-DateField - inputs whose value does not arrive through typing.
//
// Measured before this phase: page_type into input[type=date] returned ok and left
// value at "". Input.insertText cannot set the value of a date, time, month, week,
// datetime-local, color or range input, and nothing reported that - the agent believed
// the field was filled. That silent success is what this gate exists to prevent.
//
// Claims:
//   1. page_type sets a date, and the page sees input + change;
//   2. a malformed value is refused before it is written, naming the expected shape;
//   3. time and color take the same path;
//   4. range clamps to min/max and says it clamped instead of pretending;
//   5. a value the input rejects (out of range date) is reported as refused, not ok.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>date page</title>
<style>body{margin:16px;font:14px system-ui}
input{position:absolute;left:20px;width:260px}
#d{top:60px}#t{top:110px}#c{top:160px}#r{top:210px}#out{position:absolute;left:20px;top:280px}</style></head><body>
<h1>date page</h1>
<input id="d" type="date" min="2026-01-01" max="2026-12-31" aria-label="Ship date">
<input id="t" type="time" aria-label="Ship time">
<input id="c" type="color" aria-label="Accent">
<input id="r" type="range" min="0" max="10" step="2" aria-label="Amount">
<div id="out">none</div>
<script>
  window.__events = [];
  for (const id of ['d', 't', 'c', 'r']) {
    const el = document.getElementById(id);
    for (const type of ['input', 'change']) {
      el.addEventListener(type, () => {
        window.__events.push(id + ':' + type + ':' + el.value);
        document.getElementById('out').textContent = id + ' = ' + el.value;
      });
    }
  }
</script></body></html>`;

test('G-DateField: page_type sets values that typing cannot reach', async (t) => {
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
  const by = (id) => snap.outline.find((i) => i.form?.id === id);

  // 1. A date gets set, and the page handles it.
  const date = by('d');
  assert.ok(date?.ref, 'the date input has a ref');
  const wrote = await swCall(env.sw, 'pageType', { tabId, ref: date.ref, text: '2026-12-25' });
  assert.equal(wrote.ok, true);
  let state = await page.evaluate(() => ({
    value: document.getElementById('d').value,
    events: window.__events.slice(),
  }));
  assert.equal(state.value, '2026-12-25', 'the date value is set, not silently dropped');
  assert.ok(state.events.some((e) => e.startsWith('d:change')), 'the page saw a change event');

  // 2. A malformed value is refused before it reaches the field.
  await assert.rejects(
    () => swCall(env.sw, 'pageType', { tabId, ref: date.ref, text: '25/12/2026' }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /yyyy-mm-dd|date/i, 'names the shape it wants');
      return true;
    },
  );
  const unchanged = await page.evaluate(() => document.getElementById('d').value);
  assert.equal(unchanged, '2026-12-25', 'a refused value does not disturb what was there');

  // 5. A date outside min/max is refused by the platform, and that must be reported.
  await assert.rejects(
    () => swCall(env.sw, 'pageType', { tabId, ref: date.ref, text: '2030-01-01' }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /range|min|max|invalid|2026/i, 'explains why 2030 was rejected');
      return true;
    },
  );

  // 3. time and color take the same path.
  const time = by('t');
  await swCall(env.sw, 'pageType', { tabId, ref: time.ref, text: '09:30' });
  assert.equal(await page.evaluate(() => document.getElementById('t').value), '09:30');

  const color = by('c');
  await swCall(env.sw, 'pageType', { tabId, ref: color.ref, text: '#2e7db2' });
  assert.equal(await page.evaluate(() => document.getElementById('c').value), '#2e7db2');
  await assert.rejects(
    () => swCall(env.sw, 'pageType', { tabId, ref: color.ref, text: 'blue' }),
    /#rrggbb|hex/i,
  );

  // 4. range clamps, and says so.
  const range = by('r');
  const clamped = await swCall(env.sw, 'pageType', { tabId, ref: range.ref, text: '17' });
  assert.equal(clamped.ok, true);
  assert.equal(clamped.clamped, true, 'the result admits it clamped');
  assert.equal(clamped.value, '10', 'and to what the input would take');
  assert.equal(await page.evaluate(() => document.getElementById('r').value), '10');

  state = await page.evaluate(() => window.__events.slice());
  console.log('G-DateField:', JSON.stringify({ events: state.length }));
});
