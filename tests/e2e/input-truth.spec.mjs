// G-InputTruth: an input tool reports what happened to the page, not what it sent.
//
//   1. Typing goes where focus is after the click. A ref to a <label> moves focus to its
//      control, so the sensitive check has to run on the focused element too.
//   2. A field labelled only by <label for> ("CVV") is still recognised as sensitive.
//   3. Enter submits a plain form and adds a newline to a textarea; `submitted` is
//      backed by evidence, and a form that does not submit says so.
//   4. Named keys beyond arrows exist (Home), and unknown keys say what is supported.
//   5. A field under a sticky header receives the text and the result reads it back.
//   6. A person taking over mid-typing stops the typing there.
//   7. mouse_down, mouse_move, mouse_up is a drag: the move carries the button and its
//      path is interpolated; a wait in the middle does not release the press.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>input truth</title>
<style>
  html,body{margin:0;font:14px system-ui}
  header{position:sticky;top:0;height:60px;background:#eee;z-index:2}
  section{padding:8px}
  #track{position:relative;width:400px;height:30px;background:#ddd;margin:8px}
  #knob{position:absolute;left:0;top:0;width:30px;height:30px;background:#36c}
</style></head><body>
<header>sticky header</header>
<section>
  <label for="pw">Password</label> <input id="pw" type="password">
</section>
<section>
  <label for="c2">CVV</label> <input id="c2" name="f3">
</section>
<section>
  <form id="f1"><input id="q" aria-label="Search"></form>
  <input id="loose" aria-label="Loose field">
  <textarea id="ta" aria-label="Notes"></textarea>
</section>
<section style="height:900px">
  <input id="deep" aria-label="Deep field" style="margin-top:600px">
</section>
<section>
  <div id="track"><div id="knob" aria-label="Knob" role="slider" tabindex="0"></div></div>
</section>
<script>
  window.submits = 0;
  document.getElementById('f1').addEventListener('submit', (e) => { e.preventDefault(); window.submits += 1; });
  window.moves = [];
  const knob = document.getElementById('knob');
  let dragging = false;
  knob.addEventListener('pointerdown', () => { dragging = true; });
  window.addEventListener('pointermove', (e) => {
    if (dragging) window.moves.push({ x: Math.round(e.clientX), buttons: e.buttons });
  });
  window.addEventListener('pointerup', () => { dragging = false; window.ups = (window.ups || 0) + 1; });
</script></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: PAGE, viewport: { width: 1000, height: 700 } });
  await fx.call('overlay.mount', fx.tabId);
  t.after(() => fx.close());
  return fx;
}

async function refOf(fx, predicate) {
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const item = snap.outline.find(predicate);
  assert.ok(item?.ref, `no ref found in ${JSON.stringify(snap.outline.map((i) => [i.role, i.name]))}`);
  return item.ref;
}

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return String(err?.message ?? err);
  }
  return null;
}

test('G-InputTruth 1: typing through a label ref into a password field is refused', async (t) => {
  const fx = await setup(t);
  const label = await refOf(fx, (i) => i.role === 'label' || (i.name === 'Password' && i.role !== 'textbox'));
  const err = await rejects(fx.call('pageType', { tabId: fx.tabId, ref: label, text: 'hunter2' }));
  assert.match(err ?? 'resolved', /SENSITIVE_FIELD/, `expected a refusal, got ${err}`);
  assert.equal(await fx.page.evaluate(() => document.getElementById('pw').value), '', 'nothing reached the field');
});

test('G-InputTruth 2: a field labelled only by <label for>CVV</label> is sensitive', async (t) => {
  const fx = await setup(t);
  const field = await refOf(fx, (i) => i.name === 'CVV' && i.role === 'textbox');
  const err = await rejects(fx.call('pageType', { tabId: fx.tabId, ref: field, text: '123' }));
  assert.match(err ?? 'resolved', /SENSITIVE_FIELD/);
  assert.equal(await fx.page.evaluate(() => document.getElementById('c2').value), '');
});

test('G-InputTruth 3: Enter submits a plain form, adds a newline, and submitted is evidence', async (t) => {
  const fx = await setup(t);
  const search = await refOf(fx, (i) => i.name === 'Search');
  const typed = await fx.call('pageType', { tabId: fx.tabId, ref: search, text: 'hello', submit: true });
  assert.equal(await fx.page.evaluate(() => window.submits), 1, 'the form submitted exactly once');
  assert.equal(typed.submitted, true);
  assert.equal(typed.submitEvidence, 'submit-event');
  assert.equal(typed.valueMatches, true);

  // A field outside any form: Enter does nothing, and the result says so.
  const loose = await refOf(fx, (i) => i.name === 'Loose field');
  const none = await fx.call('pageType', { tabId: fx.tabId, ref: loose, text: 'x', submit: true });
  assert.equal(none.submitted, false);
  assert.equal(none.submitEvidence, 'none');
  assert.match(none.note, /no form submit/);

  // Enter in a textarea is a newline.
  const notes = await refOf(fx, (i) => i.name === 'Notes');
  await fx.call('pageType', { tabId: fx.tabId, ref: notes, text: 'a' });
  await fx.call('pageKey', { tabId: fx.tabId, key: 'Enter' });
  await fx.call('pageKey', { tabId: fx.tabId, key: 'b' });
  assert.equal(await fx.page.evaluate(() => document.getElementById('ta').value), 'a\nb');
});

test('G-InputTruth 4: Home exists; an unknown key lists the supported ones', async (t) => {
  const fx = await setup(t);
  const notes = await refOf(fx, (i) => i.name === 'Notes');
  await fx.call('pageType', { tabId: fx.tabId, ref: notes, text: 'bc' });
  await fx.call('pageKey', { tabId: fx.tabId, key: 'Home' });
  await fx.call('pageKey', { tabId: fx.tabId, key: 'a' });
  assert.equal(await fx.page.evaluate(() => document.getElementById('ta').value), 'abc');
  const err = await rejects(fx.call('pageKey', { tabId: fx.tabId, key: 'NotAKey' }));
  assert.match(err ?? '', /PageDown/, 'the error names supported keys');
});

test('G-InputTruth 5: a field under a sticky header receives the text, read back', async (t) => {
  const fx = await setup(t);
  // Scroll so the deep field sits right under the sticky header.
  await fx.page.evaluate(() => {
    const el = document.getElementById('deep');
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 40);
  });
  const deep = await refOf(fx, (i) => i.name === 'Deep field');
  const out = await fx.call('pageType', { tabId: fx.tabId, ref: deep, text: 'landed' });
  assert.equal(await fx.page.evaluate(() => document.getElementById('deep').value), 'landed');
  assert.equal(out.valueMatches, true);
});

test('G-InputTruth 6: a person taking over stops per-key typing where it was', async (t) => {
  const fx = await setup(t);
  const notes = await refOf(fx, (i) => i.name === 'Notes');
  const long = 'x'.repeat(400);
  const typing = rejects(fx.call('pageType', { tabId: fx.tabId, ref: notes, text: long, perKey: true }));
  await fx.page.waitForFunction(() => document.getElementById('ta').value.length > 5);
  await fx.call('lease.yield', 'pointerdown');
  const err = await typing;
  assert.match(err ?? 'resolved', /LEASE_LOST|PAUSED/, `typing must stop, got ${err}`);
  const typed = await fx.page.evaluate(() => document.getElementById('ta').value.length);
  assert.ok(typed < long.length, `stopped part way (${typed} of ${long.length})`);
});

test('G-InputTruth 7: mouse_down, wait_for, mouse_move, mouse_up is one interpolated drag', async (t) => {
  const fx = await setup(t);
  await fx.page.evaluate(() => document.getElementById('track').scrollIntoView({ block: 'center' }));
  const knob = await fx.page.evaluate(() => {
    const r = document.getElementById('knob').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await fx.call('pageMouseDown', { tabId: fx.tabId, x: knob.x, y: knob.y });
  // A wait between press and move must not release the press.
  await fx.call('pageWaitFor', { tabId: fx.tabId, kind: 'selector', selector: '#track', timeoutMs: 2000 });
  await fx.call('pageMouseMove', { tabId: fx.tabId, x: knob.x + 300, y: knob.y, steps: 10, durationMs: 100 });
  await fx.call('pageMouseUp', { tabId: fx.tabId });

  const moves = await fx.page.evaluate(() => window.moves);
  const ups = await fx.page.evaluate(() => window.ups);
  assert.ok(moves.length >= 5, `the move reached the page while pressed: ${JSON.stringify(moves)}`);
  assert.ok(moves.every((m) => m.buttons === 1), 'every move carries the held button');
  const xs = moves.map((m) => m.x);
  assert.ok(xs.every((x, i) => i === 0 || x >= xs[i - 1]), `monotonic path: ${xs}`);
  assert.ok(new Set(xs).size >= 4, `interpolated, not a jump: ${xs}`);
  assert.equal(ups, 1, 'released exactly once, by mouse_up');
});
