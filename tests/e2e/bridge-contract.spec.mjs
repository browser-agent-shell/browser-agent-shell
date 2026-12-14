// The bridge always calls a worker entry point as `api[fnName](args)` - one
// argument, the args object. An entry point that takes a scalar therefore receives
// `{ tabId: 12 }` where it expected `12`, and every lookup built on it becomes
// "[object Object]".
//
// That is not hypothetical: `tabsClose(tabId)` was written that way, so every call
// to `tabs_close` through the daemon answered "Refusing to close a tab the agent did
// not open" - for a tab the agent had opened. The ownership rule was doing its job
// perfectly on the string "[object Object]". Found by trying to close two tabs.
//
// Two gates: the class (every entry point's signature) and the instance (closing a
// tab the agent opened actually closes it).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EXT_ID, EXT_PATH } from './_harness.mjs';
import { fixture } from './_fixture.mjs';

const SW_SOURCE = fs.readFileSync(path.join(EXT_PATH, 'src', 'sw.js'), 'utf8');
const BRIDGE_SOURCE = fs.readFileSync(path.join(EXT_PATH, 'src', 'bridge-client.mjs'), 'utf8');

/** The tool → worker function map the bridge uses, read from its own source. */
function bridgeMap() {
  const block = BRIDGE_SOURCE.slice(
    BRIDGE_SOURCE.indexOf('const map = {'),
    BRIDGE_SOURCE.indexOf('};', BRIDGE_SOURCE.indexOf('const map = {')),
  );
  const pairs = [...block.matchAll(/(\w+):\s*'(\w+)'/g)].map(([, tool, fn]) => ({ tool, fn }));
  assert.ok(pairs.length > 20, `could not read the bridge map (found ${pairs.length})`);
  return pairs;
}

/** The first parameter's source text of a top-level `function name(...)`. */
function firstParam(fnName) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const match = re.exec(SW_SOURCE);
  if (!match) return null;
  let depth = 0;
  let i = match.index + match[0].length - 1;
  let out = '';
  for (; i < SW_SOURCE.length; i++) {
    const ch = SW_SOURCE[i];
    if (ch === '(') {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) break;
    } else if (ch === ',' && depth === 1) break;
    out += ch;
  }
  return out.trim();
}

test('G-Bridge: every entry point the bridge calls takes one args object', () => {
  const offenders = [];
  for (const { tool, fn } of bridgeMap()) {
    // Control functions legitimately take nothing.
    if (['pause', 'resume', 'stop'].includes(fn)) continue;
    const param = firstParam(fn);
    if (param === null) continue; // defined elsewhere (arrow, or a re-export)
    const takesObject = param === '' || param.startsWith('{');
    if (!takesObject) offenders.push(`${tool} → ${fn}(${param})`);
  }
  assert.deepEqual(
    offenders,
    [],
    `these entry points would receive the args object where they expect a scalar: ${offenders.join(', ')}`,
  );
  console.log('G-Bridge: all entry points take an object');
});

test('G-Bridge: tabs_close closes a tab the agent opened', async (t) => {
  const fx = await fixture({ html: '<body><h1>close me</h1></body>', viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());

  const created = await fx.call('tabsCreate', { url: `${fx.origin}/` });
  assert.ok(created?.tabId, `tabs_create returned ${JSON.stringify(created)}`);

  // Exactly the shape the bridge sends: one object, nothing spread.
  const closed = await fx.call('tabsClose', { tabId: created.tabId });
  assert.equal(closed?.closed, true, `tabs_close answered ${JSON.stringify(closed)}`);

  const gone = await fx.sw.evaluate(async (tabId) => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    return tab === null;
  }, created.tabId);
  assert.equal(gone, true, 'the tab is still there after a successful close');

  console.log('G-Bridge: closed', created.tabId);
});

test('G-Bridge: tabs_close still refuses a tab the agent did not open', async (t) => {
  const fx = await fixture({ html: '<body><h1>yours</h1></body>', viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());

  // The fixture's own tab is opened by the test, not by tabs_create.
  await assert.rejects(
    () => fx.call('tabsClose', { tabId: fx.tabId }),
    /TAB_NOT_OWNED|did not open/,
    'the ownership rule must survive the signature fix',
  );
  console.log('G-Bridge: still refuses unowned tabs');
});

test('G-Bridge: a tab the agent opens by clicking a link belongs to the agent', async (t) => {
  // `tabs_create` is not the only way the agent makes a tab. Clicking a link, or a
  // button that calls window.open, opens one too - and that is how every "new
  // project" flow on the web works. Those tabs were unowned, so the agent could not
  // group them or close them, and a real session left a pile behind.
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>opener</title>
<style>html,body{margin:0;font:16px system-ui}</style></head><body>
<a id="pop" href="/opened" target="_blank" rel="noopener">Open a new tab</a>
</body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const link = snap.outline.find((i) => /open a new tab/i.test(i.name ?? ''));
  assert.ok(link?.ref, `the link needs a ref: ${JSON.stringify(snap.outline.map((o) => o.name))}`);

  const before = await fx.sw.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id));
  await fx.call('pageClick', { tabId: fx.tabId, ref: link.ref });

  // The tab appears whenever Chrome gets to it.
  let opened = null;
  for (let i = 0; i < 40 && !opened; i++) {
    const now = await fx.sw.evaluate(async (known) => {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((tab) => !known.includes(tab.id)).map((tab) => ({ id: tab.id, url: tab.url }));
    }, before);
    opened = now[0] ?? null;
    if (!opened) await fx.page.waitForTimeout(100);
  }
  assert.ok(opened, 'the click did not open a tab at all, so this gate proves nothing');

  // Owned is the product claim: it is what lets the agent group and close it.
  // Read through `tabsList` rather than the raw storage key - the list is the
  // surface the agent actually reasons about, and hardcoding the key here only
  // tested my memory of it.
  const listed = await fx.call('tabsList');
  const row = listed.tabs.find((tab) => tab.tabId === opened.id);
  assert.equal(row?.owned, true, `the tab opened by the agent's click is not owned: ${JSON.stringify(row)}`);

  // And the point of owning it: it can be closed.
  const closed = await fx.call('tabsClose', { tabId: opened.id });
  assert.equal(closed?.closed, true, `closing the adopted tab failed: ${JSON.stringify(closed)}`);

  console.log('G-Bridge: adopted', opened.id, opened.url);
});

test('G-Bridge: a tab opened long after the agent acted is not adopted', async (t) => {
  // The window has to mean something, or "owned" becomes "every tab that ever
  // shared an opener".
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>later</title></head>
<body><a id="pop" href="/later" target="_blank">Open later</a></body></html>`,
    viewport: { width: 900, height: 600 },
  });
  t.after(() => fx.close());

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const link = snap.outline.find((i) => /open later/i.test(i.name ?? ''));
  assert.ok(link?.ref, 'need the link');

  const before = await fx.sw.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id));

  // Wait past the adoption window, then open the tab by pressing Enter on the
  // focused link from the page itself - no agent input involved.
  await fx.page.waitForTimeout(5200);
  await fx.page.evaluate(() => document.getElementById('pop').click());

  let opened = null;
  for (let i = 0; i < 40 && !opened; i++) {
    const now = await fx.sw.evaluate(async (known) => {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((tab) => !known.includes(tab.id)).map((tab) => ({ id: tab.id }));
    }, before);
    opened = now[0] ?? null;
    if (!opened) await fx.page.waitForTimeout(100);
  }
  assert.ok(opened, 'the page did not open a tab, so this gate proves nothing');

  const listed = await fx.call('tabsList', { scope: 'all' });
  const row = listed.tabs.find((tab) => tab.tabId === opened.id);
  assert.equal(row?.owned, false, `a tab the person opened was adopted: ${JSON.stringify(row)}`);

  // Clean up without the product: the person's tab is not ours to close.
  await fx.sw.evaluate(async (tabId) => chrome.tabs.remove(tabId).catch(() => {}), opened.id);
  console.log('G-Bridge: not adopted', opened.id);
});

test('G-Panel: the support section links out, and embeds nothing', async (t) => {
  // GitHub's sponsor button is offered as an embeddable iframe, but it cannot work
  // inside an extension page: the response carries `frame-ancestors *`, and per the
  // CSP spec `*` matches only network schemes, so a chrome-extension:// parent is
  // refused. Measured in Chrome: net::ERR_BLOCKED_BY_RESPONSE plus
  // "Framing 'https://github.com/' violates ... 'frame-ancestors *'".
  //
  // So both ways to support are ordinary links to real pages. That also means the
  // panel fetches nothing from a third party, and the extension needs no frame
  // carve-out in its policy.
  const html = fs.readFileSync(path.join(EXT_PATH, 'src', 'panel.html'), 'utf8');

  assert.match(html, /https:\/\/ko-fi\.com\/vovanvu/, 'the Ko-fi link is missing');
  assert.match(html, /https:\/\/github\.com\/sponsors\/vuvv-dev/, 'the Sponsor link is missing');
  assert.doesNotMatch(html, /<iframe/i, 'the panel must not embed remote content');

  const anchors = [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
  const support = anchors.filter((a) => /ko-fi\.com|github\.com/.test(a));
  assert.equal(support.length, 2, `expected two support links, found ${support.length}`);
  for (const a of support) {
    assert.match(a, /target="_blank"/, `support link must open a new tab: ${a}`);
    assert.match(a, /rel="[^"]*noopener/, `support link must carry noopener: ${a}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8'));
  const csp = manifest.content_security_policy?.extension_pages ?? '';
  assert.doesNotMatch(csp, /script-src[^;]*https?:/, `remote scripts must never be allowed: ${csp}`);
  assert.doesNotMatch(csp, /frame-src/, `no frame carve-out is needed when nothing is embedded: ${csp}`);

  // And it renders: both links are real anchors with the expected hrefs.
  const fx = await fixture({ html: '<body><h1>panel</h1></body>', viewport: { width: 900, height: 700 } });
  t.after(() => fx.close());
  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(300);
  const seen = await panel.evaluate(() => ({
    kofi: document.getElementById('kofi')?.getAttribute('href') ?? null,
    sponsor: document.getElementById('sponsor')?.getAttribute('href') ?? null,
    sponsorTag: document.getElementById('sponsor')?.tagName ?? null,
    iframes: document.querySelectorAll('iframe').length,
  }));
  assert.equal(seen.kofi, 'https://ko-fi.com/vovanvu');
  assert.equal(seen.sponsor, 'https://github.com/sponsors/vuvv-dev');
  assert.equal(seen.sponsorTag, 'A', 'the Sponsor control must be a link, not an embedded frame');
  assert.equal(seen.iframes, 0);

  console.log('G-Panel support:', JSON.stringify(seen));
});
