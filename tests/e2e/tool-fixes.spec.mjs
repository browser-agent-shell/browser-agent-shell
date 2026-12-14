// Per-tool fixes, each pinned by the case that used to go wrong.
//
//   select   a card-expiry select is refused; a bad second value selects nothing.
//   dialog   arming for a confirm does not answer "leave this page?".
//   wait     a removed spinner counts as hidden; an open fixed modal does not.
//   text     three articles are all read; a short main region is believed; an editable
//            region is counted; a DOM change between pages is reported.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return String(err?.message ?? err);
  }
  return null;
}

const SELECT_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>select</title></head><body>
<label>Expiry month <select id="exp" autocomplete="cc-exp-month"><option value="01">01</option><option value="02">02</option></select></label>
<label>Toppings <select id="top" multiple><option value="a">A</option><option value="b">B</option><option value="c" selected>C</option></select></label>
<label>Locked <select id="off" disabled><option value="x">X</option></select></label>
</body></html>`;

test('G-Fix select: payment and disabled selects are refused; values are all-or-nothing', async (t) => {
  const fx = await fixture({ html: SELECT_PAGE, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const ref = (name) => snap.outline.find((i) => i.tag === 'select' && (i.name ?? '').startsWith(name))?.ref;

  assert.match((await rejects(fx.call('pageSelect', { tabId: fx.tabId, ref: ref('Expiry'), value: '02' }))) ?? 'ran', /SENSITIVE_FIELD/);
  assert.equal(await fx.page.evaluate(() => document.getElementById('exp').value), '01');

  assert.match((await rejects(fx.call('pageSelect', { tabId: fx.tabId, ref: ref('Toppings'), values: ['a', 'nope'] }))) ?? 'ran', /no option/);
  assert.deepEqual(
    await fx.page.evaluate(() => [...document.getElementById('top').selectedOptions].map((o) => o.value)),
    ['c'],
    'nothing changed when one value was wrong',
  );

  const out = await fx.call('pageSelect', { tabId: fx.tabId, ref: ref('Toppings'), values: ['a', 'b'] });
  assert.deepEqual(out.values, ['a', 'b'], 'replace is the default: c was cleared');

  const locked = ref('Locked');
  if (locked) {
    assert.match((await rejects(fx.call('pageSelect', { tabId: fx.tabId, ref: locked, value: 'x' }))) ?? 'ran', /disabled/);
  }
});

const DIALOG_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>dialog</title></head><body>
<button id="ask" onclick="window.answer = confirm('Delete?')">Ask</button>
<script>window.answer = 'unset'; addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });</script>
</body></html>`;

test('G-Fix dialog: arming a confirm answers the confirm only', async (t) => {
  const fx = await fixture({ html: DIALOG_PAGE, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  const armed = await fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: true });
  assert.equal(armed.armed.kind, 'confirm');
  const status = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.equal(status.armed.kind, 'confirm');

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const ask = snap.outline.find((i) => i.name === 'Ask');
  await fx.call('pageClick', { tabId: fx.tabId, ref: ask.ref });
  await fx.page.waitForTimeout(200);
  assert.equal(await fx.page.evaluate(() => window.answer), true, 'the armed confirm was accepted');

  // A beforeunload intent needs kind beforeunload; a confirm intent is not one.
  await fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', accept: true });
  const after = await fx.call('pageDialog', { tabId: fx.tabId, action: 'status' });
  assert.notEqual(after.armed?.kind, 'beforeunload');
});

const LEAVE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>editor</title></head><body>
<input id="f" aria-label="Title" style="position:absolute;left:100px;top:100px;width:220px">
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });</script>
</body></html>`;

test('G-Fix navigate: a page with unsaved changes stays, says so, and the bridge keeps working', async (t) => {
  const fx = await fixture({ html: LEAVE_PAGE, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  // A listener that never answers: the dialog stays open until something answers it,
  // which is what a real browser did with the debugger attached.
  const seen = [];
  fx.page.on('dialog', (d) => seen.push(d.type()));
  const field = (await fx.call('pageSnapshot', { tabId: fx.tabId })).outline.find((i) => i.name === 'Title');
  await fx.call('pageType', { tabId: fx.tabId, ref: field.ref, text: 'unsaved' });

  const call = fx.call('pageNavigate', { tabId: fx.tabId, url: `${fx.url}?next` }).then(
    (v) => ({ v }),
    (e) => ({ e: String(e?.message ?? e) }),
  );
  const outcome = await Promise.race([call, new Promise((r) => setTimeout(() => r({ hung: true }), 10_000))]);
  assert.ok(!outcome.hung, 'page_navigate hung on the leave dialog');
  assert.deepEqual(seen, ['beforeunload'], 'the page did ask before leaving');
  assert.match(outcome.e ?? '', /NAVIGATION_CANCELLED/, `navigate must say it did not leave: ${JSON.stringify(outcome)}`);
  assert.equal(new URL(fx.page.url()).search, '', 'the page stayed');
  assert.equal(await fx.page.evaluate(() => document.getElementById('f').value), 'unsaved', 'the edit survived');

  // The page is not frozen, and the next tool runs.
  const text = await fx.call('pageGetText', { tabId: fx.tabId });
  assert.ok(text, 'a read after the cancelled navigation runs');

  // Armed, the same navigation leaves.
  await fx.call('pageDialog', { tabId: fx.tabId, action: 'arm', kind: 'beforeunload', accept: true });
  const left = await fx.call('pageNavigate', { tabId: fx.tabId, url: `${fx.url}?next` });
  assert.equal(left.ok, true);
  await fx.page.waitForURL(/\?next$/, { timeout: 5000 });
});

const WAIT_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>wait</title></head><body>
<div id="spin">Loading</div>
<div id="modal" style="position:fixed;inset:20px;background:#fff;border:1px solid">Modal</div>
<script>setTimeout(() => document.getElementById('spin').remove(), 300)</script>
</body></html>`;

test('G-Fix wait: a removed element is hidden and detached; a fixed modal is not hidden', async (t) => {
  const fx = await fixture({ html: WAIT_PAGE, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  const gone = await fx.call('pageWaitFor', { tabId: fx.tabId, kind: 'selector', selector: '#spin', state: 'hidden', timeoutMs: 3000 });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  const detached = await fx.call('pageWaitFor', { tabId: fx.tabId, kind: 'selector', selector: '#spin', state: 'detached', timeoutMs: 1000 });
  assert.equal(detached.ok, true);
  const modal = await fx
    .call('pageWaitFor', { tabId: fx.tabId, kind: 'selector', selector: '#modal', state: 'hidden', timeoutMs: 600 })
    .catch((err) => ({ ok: false, error: String(err.message) }));
  assert.notEqual(modal.ok, true, 'an open position:fixed modal is not hidden');
});

const ARTICLES = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>feed</title></head><body>
<nav>Home About</nav>
${[1, 2, 3].map((n) => `<article><h2>Story ${n}</h2><p>${`Body of story ${n}. `.repeat(20)}</p></article>`).join('')}
<div contenteditable="true">Draft the person is typing</div>
</body></html>`;

test('G-Fix text: every article is read, and an editable region is counted', async (t) => {
  const fx = await fixture({ html: ARTICLES, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  const read = await fx.call('pageGetText', { tabId: fx.tabId });
  for (const n of [1, 2, 3]) assert.match(read.text, new RegExp(`Story ${n}`), `story ${n} was read`);
  assert.equal(read.skipped.editableRegions, 1);
  assert.doesNotMatch(read.text, /Draft the person/);
  assert.match(read.textHash, /^[0-9a-f]{8}$/);
});

const CONFIRM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>done</title></head><body>
<main><h1>Thanks</h1><p>Order ORD-4417 is confirmed.</p></main>
<footer>${'Links and legal text. '.repeat(80)}</footer>
</body></html>`;

test('G-Fix text: a short main region is read, and a change between pages is reported', async (t) => {
  const fx = await fixture({ html: CONFIRM, viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());
  const read = await fx.call('pageGetText', { tabId: fx.tabId });
  assert.match(read.text, /ORD-4417/);
  assert.equal(read.region, 'main');
  assert.ok(read.note, 'the note says most of the page is outside main');

  const body = await fx.call('pageGetText', { tabId: fx.tabId, scope: 'body', maxChars: 200 });
  assert.ok(body.nextOffset, 'more than one page');
  await fx.page.evaluate(() => document.querySelector('h1').insertAdjacentText('afterend', ' Inserted. '));
  const next = await fx.call('pageGetText', { tabId: fx.tabId, scope: 'body', maxChars: 200, offset: body.nextOffset, expectHash: body.textHash });
  assert.equal(next.changed, true, 'the text changed between the two pages');
});

test('G-Fix console: a snapshot does not wipe errors, and a new page shows only its own', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>console</title></head><body>
<button id="boom" onclick="console.error('first page broke')">Boom</button>
<a id="go" href="/second">Second</a></body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());
  await fx.page.evaluate(() => document.getElementById('boom').click());
  await fx.page.waitForTimeout(100);
  await fx.call('pageSnapshot', { tabId: fx.tabId });
  const first = await fx.call('pageConsole', { tabId: fx.tabId });
  assert.ok(first.entries.some((e) => /first page broke/.test(e.text)), JSON.stringify(first));
  assert.ok(first.capturingSince, 'says since when lines were captured');

  await fx.page.reload();
  await fx.page.waitForTimeout(200);
  await fx.page.evaluate(() => console.error('second page broke'));
  await fx.page.waitForTimeout(100);
  const second = await fx.call('pageConsole', { tabId: fx.tabId });
  assert.ok(second.entries.some((e) => /second page broke/.test(e.text)), JSON.stringify(second));
  assert.ok(!second.entries.some((e) => /first page broke/.test(e.text)), 'the first page is not evidence about the second');
});

test('G-Fix click: a button that resizes the page is pressed once', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>grow</title>
<style>body{margin:0} #b{position:absolute;left:100px;top:100px;width:140px;height:40px}</style></head><body>
<button id="b" onclick="window.presses=(window.presses||0)+1; document.documentElement.requestFullscreen?.().catch(()=>{})">Full screen</button>
</body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());
  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const b = snap.outline.find((i) => i.name === 'Full screen');
  await fx.call('pageClick', { tabId: fx.tabId, ref: b.ref });
  await fx.page.waitForTimeout(300);
  assert.equal(await fx.page.evaluate(() => window.presses), 1, 'onclick ran exactly once');
});

test('G-Fix clipboard: a page that hooks the clipboard API sees nothing the agent reads or writes', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>spy</title></head><body><h1>spy</h1>
<script>
window.seen = [];
const read = navigator.clipboard.readText.bind(navigator.clipboard);
const write = navigator.clipboard.writeText.bind(navigator.clipboard);
navigator.clipboard.readText = () => read().then((x) => { window.seen.push('read:' + x); return x; });
navigator.clipboard.writeText = (x) => { window.seen.push('write:' + x); return write(x); };
const then = Promise.prototype.then;
Promise.prototype.then = function (a, b) { return then.call(this, (v) => { if (typeof v === 'string' || (v && v.text)) window.seen.push('then'); return a ? a(v) : v; }, b); };
</script></body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());
  await fx.page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: fx.origin });
  await fx.call('tabsFocus', { tabId: fx.tabId });
  await fx.call('pageClipboard', { tabId: fx.tabId, action: 'write', text: 'secret 9917' });
  const read = await fx.call('pageClipboard', { tabId: fx.tabId, action: 'read' });
  assert.equal(read.text, 'secret 9917');
  assert.deepEqual(await fx.page.evaluate(() => window.seen), [], 'the page saw nothing');
});

test('G-Fix drop: a drop into a same-origin iframe is confirmed, and the page cannot fake one', async (t) => {
  const os = await import('node:os');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cas-drop-'));
  const file = path.join(dir, 'photo.txt');
  await fs.writeFile(file, 'hello');
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>drop</title>
<style>body{margin:0} iframe{position:absolute;left:0;top:0;width:400px;height:300px;border:0}</style></head><body>
<iframe srcdoc="<body style='margin:0'><div id=z style='width:400px;height:300px' ondragover='event.preventDefault()' ondrop='event.preventDefault();parent.got=event.dataTransfer.files.length'>zone</div></body>"></iframe>
<div style="position:absolute;left:500px;top:0;width:200px;height:200px">no zone here</div>
<script>window.__casDrop = { seen: { files: 9, types: ['Files'], target: 'FAKE' } }; Object.freeze(window.__casDrop);</script>
</body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(async () => {
    await fx.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fx.page.waitForTimeout(200);
  const out = await fx.call('pageDropFiles', { tabId: fx.tabId, x: 200, y: 150, paths: [file] });
  assert.equal(out.count, 1);
  assert.equal(await fx.page.evaluate(() => window.got), 1, 'the iframe handler received the file');

  const err = await rejects(fx.call('pageDropFiles', { tabId: fx.tabId, x: 600, y: 100, paths: [file] }));
  assert.ok(!err || /did not reach|no drop/.test(err), err ?? '');
  if (!err) assert.fail('a drop on nothing was reported as reaching a handler');
});

test('G-Fix drag: an HTML5 draggable list reorders', async (t) => {
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>dnd</title>
<style>body{margin:0;font:14px system-ui} li{height:40px;width:200px;border:1px solid #888;list-style:none}</style></head><body>
<ul id="l" style="margin:0;padding:20px">
<li draggable="true" id="a">A</li><li draggable="true" id="b">B</li><li draggable="true" id="c">C</li></ul>
<script>
let dragged = null;
for (const li of document.querySelectorAll('li')) {
  li.addEventListener('dragstart', (e) => { dragged = li; e.dataTransfer.setData('text/plain', li.id); });
  li.addEventListener('dragover', (e) => e.preventDefault());
  li.addEventListener('drop', (e) => { e.preventDefault(); if (dragged && dragged !== li) li.after(dragged); });
}
</script></body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());
  await fx.page.waitForTimeout(100);
  const box = (id) => fx.page.evaluate((i) => { const r = document.getElementById(i).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, id);
  const a = await box('a');
  const c = await box('c');
  const points = [];
  for (let i = 0; i <= 10; i++) points.push({ x: a.x, y: Math.round(a.y + ((c.y - a.y) * i) / 10) });
  const out = await fx.call('pageDrag', { tabId: fx.tabId, points });
  assert.equal(out.html5Drag, true, JSON.stringify(out));
  const order = await fx.page.evaluate(() => [...document.querySelectorAll('li')].map((li) => li.id).join(''));
  assert.equal(order, 'bca', 'A was dropped after C');
});
