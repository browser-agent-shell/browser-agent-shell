// page_type with `replace` must actually replace.
//
// Measured on Wikipedia's search box: typing into a field that already held text
// produced "ProtocoChrome Chrome DevTools Protocol". insertText lands at the caret,
// and the click that focuses the field puts the caret wherever it lands. A person
// selects all first; the agent could not ask for that, so every "fill this field"
// task against a pre-filled input produced mangled text.
//
// The default stays insert-at-caret, because that is what typing means. `replace` is
// the opt-in for the other case, and it is what a task description usually implies.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>type</title>
<style>html,body{margin:0;font:15px system-ui}input{width:400px;padding:10px;font-size:15px}</style>
</head><body>
<label for="a">Prefilled</label><input id="a" value="old value that is long enough">
<label for="b">Empty</label><input id="b" value="">
<label for="c">Search</label><input id="c" type="search" value="old search">
</body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

test('G-Type: replace replaces the whole value, and the default still inserts at the caret', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  // The outline carries role and accessible name, not the DOM id.
  const prefilled = snap.outline.find((i) => i.role === 'textbox' && /prefilled/i.test(i.name ?? ''));
  assert.ok(prefilled?.ref, `need the prefilled input: ${JSON.stringify(snap.outline.map((o) => o.name))}`);

  // The default: typing appends at the caret, which is what the tool always did.
  await fx.call('pageType', { tabId: fx.tabId, ref: prefilled.ref, text: 'X' });
  const afterDefault = await fx.page.evaluate(() => document.getElementById('a').value);
  assert.ok(afterDefault.length > 'old value that is long enough'.length, `default must not clear: "${afterDefault}"`);

  // With replace, the old value is gone entirely.
  await fx.call('pageType', { tabId: fx.tabId, ref: prefilled.ref, text: 'Chrome DevTools Protocol', replace: true });
  const afterReplace = await fx.page.evaluate(() => document.getElementById('a').value);
  assert.equal(
    afterReplace,
    'Chrome DevTools Protocol',
    `replace must produce exactly the text typed, got "${afterReplace}"`,
  );

  // And it works twice in a row on the same field, which is the case a demo hits.
  await fx.call('pageType', { tabId: fx.tabId, ref: prefilled.ref, text: 'Second try', replace: true });
  const again = await fx.page.evaluate(() => document.getElementById('a').value);
  assert.equal(again, 'Second try', `second replace produced "${again}"`);

  console.log('G-Type: replace ok');
});

test('G-Type: an empty field is unaffected by replace', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const empty = snap.outline.find((i) => i.role === 'textbox' && /empty/i.test(i.name ?? ''));
  assert.ok(empty?.ref, 'need the empty input');

  await fx.call('pageType', { tabId: fx.tabId, ref: empty.ref, text: 'hello', replace: true });
  const value = await fx.page.evaluate(() => document.getElementById('b').value);
  assert.equal(value, 'hello', `got "${value}"`);

  console.log('G-Type: empty field ok');
});

test('G-Type: replace works on a type=search input, the shape a real site uses', async (t) => {
  // Wikipedia's search box is type=search, and that is where the bug was measured:
  // typing into it produced "'ools ProtocoChrChrome DevTools Protocol". select() on an
  // input is the fix, and this pins it on the same element type.
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const box = snap.outline.find((i) => i.role === 'searchbox' || (i.role === 'textbox' && /search/i.test(i.name ?? '')));
  assert.ok(box?.ref, `need the search box: ${JSON.stringify(snap.outline.map((o) => `${o.role}:${o.name}`))}`);

  await fx.call('pageType', { tabId: fx.tabId, ref: box.ref, text: 'Chrome DevTools Protocol', replace: true });
  const value = await fx.page.evaluate(() => document.getElementById('c').value);
  assert.equal(value, 'Chrome DevTools Protocol', `got "${value}"`);

  // Twice, because a demo types, searches, then types again.
  await fx.call('pageType', { tabId: fx.tabId, ref: box.ref, text: 'second query', replace: true });
  const again = await fx.page.evaluate(() => document.getElementById('c').value);
  assert.equal(again, 'second query', `got "${again}"`);

  console.log('G-Type: type=search ok');
});
