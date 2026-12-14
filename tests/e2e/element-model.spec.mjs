// G-Element: one model of an element - its name, its role, where it is - shared by
// the snapshot, find, the hit test and the click.
//
//   1. What a person typed into a textarea or an editable region is never an element
//      name, in the snapshot, in find, or under the cursor.
//   2. find by role finds headings, and finds buttons inside open and closed shadow roots.
//   3. A select with 120 options is one combobox line, not 121.
//   4. The outline is in document order, and an inline sentence reads as one sentence.
//   5. A click by ref on a button inside an open shadow root runs its handler.
//   6. A click by ref inside a same-origin iframe below the fold lands.
//   7. A scroller inside a shadow root scrolls by wheel, and the page's own many
//      overflowing rows do not confuse the check.
//   8. <input type=submit value="Sign in"> is named "Sign in" in the snapshot and text.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const SECRET = 'typed-secret-4417';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>element model</title>
<style>
  html,body{margin:0;font:14px system-ui}
  .ell{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:200px}
</style></head><body>
<h2 id="first">Intro heading</h2>
<p id="price">Price: <b>$5</b> per month</p>
<button id="mid">Middle button</button>
<p>Closing line</p>
<textarea id="ta" aria-label="Notes"></textarea>
<div id="ce" contenteditable="true" style="min-height:20px;border:1px solid #999"></div>
<select id="big" aria-label="Country">${Array.from({ length: 120 }, (_, i) => `<option value="c${i}">Country ${i}</option>`).join('')}</select>
<form><input type="submit" value="Sign in"></form>
<div id="open-host"></div>
<div id="closed-host"></div>
<div id="scroll-host"></div>
${Array.from({ length: 100 }, (_, i) => `<div class="ell">row ${i} with a long tail of text that overflows its box</div>`).join('')}
<div style="height:1500px"></div>
<iframe id="fr" style="width:300px;height:120px" srcdoc="<button id='inner' onclick='parent.innerClicks=(parent.innerClicks||0)+1'>Inner button</button>"></iframe>
<script>
  window.shadowClicks = 0;
  const open = document.getElementById('open-host').attachShadow({ mode: 'open' });
  open.innerHTML = '<button id="sb">Shadow open button</button>';
  open.getElementById('sb').addEventListener('click', () => { window.shadowClicks += 1; });
  const closed = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
  closed.innerHTML = '<button>Shadow closed button</button>';
  const sc = document.getElementById('scroll-host').attachShadow({ mode: 'open' });
  sc.innerHTML = '<div id="scroller" style="height:120px;width:300px;overflow:auto;border:1px solid #333">'
    + Array.from({ length: 40 }, (_, i) => '<div style="height:30px">item ' + i + '</div>').join('') + '</div>';
  window.shadowScroller = () => sc.getElementById('scroller').scrollTop;
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

test('G-Element 1: typed text is never a name (snapshot, find, cursor)', async (t) => {
  const fx = await setup(t);
  await fx.page.fill('#ta', SECRET);
  await fx.page.click('#ce');
  await fx.page.keyboard.type(SECRET);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(!JSON.stringify(snap.outline).includes(SECRET), 'snapshot leaked typed text');
  const found = await fx.call('pageFind', { tabId: fx.tabId, role: 'textbox' });
  assert.ok(!JSON.stringify(found).includes(SECRET), `find leaked typed text: ${JSON.stringify(found)}`);
  const box = await fx.page.evaluate(() => {
    const r = document.getElementById('ce').getBoundingClientRect();
    return { x: r.x + 5, y: r.y + 5 };
  });
  await fx.call('pageMouseMove', { tabId: fx.tabId, x: box.x, y: box.y });
  const under = await fx.call('pageCursorPosition', { tabId: fx.tabId });
  assert.ok(!JSON.stringify(under).includes(SECRET), `cursor leaked typed text: ${JSON.stringify(under)}`);
});

test('G-Element 2: find by role finds headings and buttons in open and closed shadow roots', async (t) => {
  const fx = await setup(t);
  const headings = await fx.call('pageFind', { tabId: fx.tabId, role: 'heading' });
  assert.ok(headings.results.some((r) => r.name === 'Intro heading'), JSON.stringify(headings));
  const open = await fx.call('pageFind', { tabId: fx.tabId, query: 'Shadow open button' });
  assert.equal(open.results[0]?.name, 'Shadow open button');
  const closed = await fx.call('pageFind', { tabId: fx.tabId, query: 'Shadow closed button' });
  assert.equal(closed.results[0]?.name, 'Shadow closed button');
});

test('G-Element 3: a select with 120 options is one combobox line', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const rows = snap.outline.filter((i) => /Country/.test(i.name ?? ''));
  assert.equal(rows.length, 1, `rows: ${JSON.stringify(rows.map((r) => [r.role, r.name]))}`);
  assert.equal(rows[0].role, 'combobox');
});

test('G-Element 4: document order, and an inline sentence is one line', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const names = snap.outline.map((i) => i.name);
  assert.ok(names.includes('Price: $5 per month'), `no whole sentence: ${JSON.stringify(names.slice(0, 8))}`);
  const order = ['Intro heading', 'Price: $5 per month', 'Middle button', 'Closing line'].map((n) => names.indexOf(n));
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), `order ${order}: ${JSON.stringify(names.slice(0, 8))}`);
});

test('G-Element 5: a click by ref inside an open shadow root runs the handler', async (t) => {
  const fx = await setup(t);
  const found = await fx.call('pageFind', { tabId: fx.tabId, query: 'Shadow open button' });
  await fx.call('pageClick', { tabId: fx.tabId, ref: found.results[0].ref });
  assert.equal(await fx.page.evaluate(() => window.shadowClicks), 1);
});

test('G-Element 6: a click by ref inside a same-origin iframe below the fold lands', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const inner = snap.outline.find((i) => i.name === 'Inner button');
  assert.ok(inner?.ref, 'the iframe button has a ref');
  await fx.call('pageClick', { tabId: fx.tabId, ref: inner.ref });
  assert.equal(await fx.page.evaluate(() => window.innerClicks), 1);
});

test('G-Element 7: a shadow-root scroller scrolls by wheel, once', async (t) => {
  const fx = await setup(t);
  const point = await fx.page.evaluate(() => {
    const host = document.getElementById('scroll-host');
    host.scrollIntoView({ block: 'center' });
    const r = host.getBoundingClientRect();
    return { x: r.x + 100, y: r.y + 60 };
  });
  const out = await fx.call('pageScroll', { tabId: fx.tabId, x: point.x, y: point.y, deltaY: 200 });
  assert.equal(out.scrolled, true, JSON.stringify(out));
  assert.equal(out.via, 'wheel', JSON.stringify(out));
  const top = await fx.page.evaluate(() => window.shadowScroller());
  assert.ok(top > 50 && top <= 260, `scrolled once, not twice: ${top}`);
});

test('G-Element 8: <input type=submit value="Sign in"> is named in snapshot and text', async (t) => {
  const fx = await setup(t);
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  assert.ok(snap.outline.some((i) => i.name === 'Sign in'), 'snapshot names the submit');
  const text = await fx.call('pageGetText', { tabId: fx.tabId, scope: 'body' });
  assert.match(text.text, /Sign in/);
});
