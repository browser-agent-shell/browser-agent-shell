// G-Select - choosing an option in a native <select>.
//
// Measured before this phase: the select reached the outline as a combobox, every
// option arrived with ref null, clicking an option threw BAD_ARGS, and focusing the
// select then ArrowDown+Enter left value at "a". The popup is drawn by the browser,
// not in the DOM, so no amount of clicking or key pressing reaches it.
//
// Five claims, in order of what breaks first on a real form:
//   1. the options are visible to the agent at all (value + label + selected);
//   2. page_select by label changes the value AND fires a change the page sees;
//   3. a label that does not exist is refused, naming the options that do;
//   4. multiple selects take several values;
//   5. index picks a specific option when the value is ambiguous.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launchWithExtension, startServer, swCall } from './_harness.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>select page</title>
<style>body{margin:16px;font:14px system-ui}
select,label{position:absolute;left:20px}
#country{top:60px;width:240px}#picks{top:110px;width:240px}
#tag{top:160px}#out{position:absolute;left:20px;top:260px}</style></head><body>
<h1>select page</h1>
<select id="country" aria-label="Country">
  <option value="vn">Vietnam</option>
  <option value="jp">Japan</option>
  <option value="kr">Korea</option>
  <option value="de" disabled>Germany (unavailable)</option>
</select>
<label for="picks">Picks</label>
<select id="picks" multiple size="3" aria-label="Picks">
  <option value="a">Alpha</option>
  <option value="b">Beta</option>
  <option value="c">Gamma</option>
</select>
<select id="tag" aria-label="Tag">
  <option value="x">X</option>
  <option value="dup">Same label</option>
  <option value="dup">Same label</option>
</select>
<div id="out">none</div>
<script>
  window.__events = [];
  for (const id of ['country', 'picks', 'tag']) {
    const el = document.getElementById(id);
    for (const type of ['input', 'change']) {
      el.addEventListener(type, () => {
        window.__events.push(id + ':' + type + ':' + [...el.selectedOptions].map((o) => o.value).join(','));
        document.getElementById('out').textContent =
          id + ' = ' + [...el.selectedOptions].map((o) => o.textContent).join(' | ');
      });
    }
  }
</script></body></html>`;

test('G-Select: options are visible, and page_select changes what the page sees', async (t) => {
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

  // 1. The options have to be in the snapshot, or nothing can choose them.
  const snap = await swCall(env.sw, 'pageSnapshot', { tabId });
  const country = snap.outline.find((i) => i.form?.id === 'country');
  assert.ok(country, 'the select is in the outline');
  assert.equal(country.role, 'combobox', 'and reads as a combobox');
  assert.ok(Array.isArray(country.options), 'the select carries its options');
  assert.deepEqual(
    country.options.map((o) => [o.value, o.label, o.selected]),
    [['vn', 'Vietnam', true], ['jp', 'Japan', false], ['kr', 'Korea', false], ['de', 'Germany (unavailable)', false]],
    'value, label and selected for every option',
  );
  assert.equal(country.options.find((o) => o.value === 'de').disabled, true, 'disabled options are marked');

  // 2. Selecting by label changes the value and fires events the page handles.
  const byLabel = await swCall(env.sw, 'pageSelect', { tabId, ref: country.ref, label: 'Japan' });
  assert.equal(byLabel.ok, true);
  assert.equal(byLabel.value, 'jp');
  assert.equal(byLabel.label, 'Japan');
  let state = await page.evaluate(() => ({
    value: document.getElementById('country').value,
    out: document.getElementById('out').textContent,
    events: window.__events.slice(),
  }));
  assert.equal(state.value, 'jp', 'the page sees the new value');
  assert.match(state.out, /Japan/, 'the page change handler ran');
  assert.ok(state.events.some((e) => e.startsWith('country:change')), 'a change event reached the page');

  // 3. A label that is not there is refused, and says what is there.
  await assert.rejects(
    () => swCall(env.sw, 'pageSelect', { tabId, ref: country.ref, label: 'Atlantis' }),
    (err) => {
      const message = String(err.message);
      assert.match(message, /Atlantis/, 'names the label that was asked for');
      assert.match(message, /Vietnam|Japan|Korea/, 'lists options that exist');
      return true;
    },
  );

  // A disabled option is refused by name, not silently skipped.
  await assert.rejects(
    () => swCall(env.sw, 'pageSelect', { tabId, ref: country.ref, value: 'de' }),
    /disabled/i,
  );

  // 4. multiple: several values at once.
  const picks = snap.outline.find((i) => i.form?.id === 'picks');
  const many = await swCall(env.sw, 'pageSelect', { tabId, ref: picks.ref, values: ['a', 'c'] });
  assert.deepEqual(many.values, ['a', 'c']);
  state = await page.evaluate(() => [...document.getElementById('picks').selectedOptions].map((o) => o.value));
  assert.deepEqual(state, ['a', 'c'], 'both options are selected in the page');

  // A single-valued select refuses an array.
  await assert.rejects(
    () => swCall(env.sw, 'pageSelect', { tabId, ref: country.ref, values: ['vn', 'jp'] }),
    /one value|not multiple|single/i,
  );

  // 5. index picks an option when two share a label.
  const tag = snap.outline.find((i) => i.form?.id === 'tag');
  const byIndex = await swCall(env.sw, 'pageSelect', { tabId, ref: tag.ref, index: 2 });
  assert.deepEqual(byIndex.indexes, [2], 'the result reports which option index was taken');
  const tagValue = await page.evaluate(() => document.getElementById('tag').selectedIndex);
  assert.equal(tagValue, 2, 'the third option is selected');

  console.log('G-Select:', JSON.stringify({ options: country.options.length, byLabel: byLabel.value }));
});
