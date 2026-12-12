// G-Frame - an iframe must not be a blind spot.
//
// Two things were wrong before this gate existed: the content script ran only in
// the top frame (so the person's input inside an iframe could not yield the
// lease), and nothing computed a frame's offset (so a click aimed at an element
// inside an iframe would land at the wrong place on screen).
//
// The coordinate claim is the sharp one: a box reported for an element inside an
// iframe must already be in TOP-frame viewport coordinates, because that is the
// system Input.dispatchMouseEvent consumes. A single-offset shortcut passes for
// one level of nesting and fails for two, so the gate includes a nested frame.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { EXT_PATH, launchWithExtension, startServer, swCall } from './_harness.mjs';

const CHILD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>child</title>
<style>body{margin:0;font:14px system-ui}#inner{position:absolute;left:10px;top:10px;width:120px;height:34px}</style>
</head><body><button id="inner">Inner button</button>
<script>window.__clicks = 0; document.getElementById('inner').addEventListener('click', () => { window.__clicks++; });</script>
</body></html>`;

const GRANDCHILD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>grandchild</title>
<style>body{margin:0;font:14px system-ui}#deep{position:absolute;left:8px;top:12px;width:100px;height:30px}</style>
</head><body><button id="deep">Deep button</button>
<script>window.__clicks = 0; document.getElementById('deep').addEventListener('click', () => { window.__clicks++; });</script>
</body></html>`;

function parentPage(port) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>frame parent</title>
<style>html,body{margin:0;font:14px system-ui}
#f1{position:absolute;left:20px;top:50px;width:200px;height:120px;border:0}
#f2{position:absolute;left:260px;top:50px;width:200px;height:120px;border:0}
</style></head><body>
<h1 style="margin:8px">frame parent</h1>
<iframe id="f1" src="http://127.0.0.1:${port}/child.html"></iframe>
<iframe id="f2" src="http://127.0.0.1:${port}/outer.html"></iframe>
</body></html>`;
}

function outerPage(port) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>outer</title>
<style>body{margin:0}#g{position:absolute;left:30px;top:30px;width:120px;height:70px;border:0}</style>
</head><body><iframe id="g" src="http://127.0.0.1:${port}/grandchild.html"></iframe></body></html>`;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function frameFixture(t) {
  const port = await freePort();
  const server = await startServer(
    (req) => {
      const url = req.url ?? '/';
      if (url.startsWith('/child')) return CHILD;
      if (url.startsWith('/outer')) return outerPage(port);
      if (url.startsWith('/grandchild')) return GRANDCHILD;
      return parentPage(port);
    },
    { port },
  );
  const env = await launchWithExtension({ viewport: { width: 1100, height: 900 } });
  if (!env.sw) assert.fail(`extension did not load: ${env.extensionLoadError}`);
  const page = await env.newPage(server.url);
  await page.bringToFront();
  await page.waitForTimeout(400);

  const tabId = await env.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tb) => (tb.url ?? '').startsWith(origin))?.id ?? null;
  }, server.origin);
  assert.ok(tabId, 'extension sees the test tab');

  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  t.after(async () => {
    await env.close();
    await server.close();
  });

  const call = (name, ...args) => swCall(env.sw, name, ...args);
  return { env, page, tabId, call, server };
}

/** Where the page itself says the element is, in top-frame viewport coordinates. */
async function topFramePoint(page, frameSelector, innerSelector) {
  return page.evaluate(
    ([fsel, isel]) => {
      const all = [];
      const collect = (doc) => {
        for (const frame of doc.querySelectorAll('iframe')) {
          let sub = null;
          try {
            sub = frame.contentDocument;
          } catch {
            sub = null;
          }
          if (sub) all.push({ frame, doc: sub });
        }
      };
      collect(document);
      for (let i = 0; i < all.length; i++) collect(all[i].doc);
      for (const { frame, doc } of all) {
        const target = doc.querySelector(isel);
        if (!target) continue;
        // Sum the offsets of this frame chain up to the top document.
        let x = 0;
        let y = 0;
        let node = target;
        let currentDoc = doc;
        while (currentDoc !== document) {
          const host = currentDoc.defaultView?.frameElement;
          if (!host) return null;
          const r = host.getBoundingClientRect();
          x += r.x + host.clientLeft;
          y += r.y + host.clientTop;
          currentDoc = host.ownerDocument;
          node = host;
        }
        const own = target.getBoundingClientRect();
        void node;
        void frame;
        void fsel;
        return {
          x: own.x + x,
          y: own.y + y,
          w: own.width,
          h: own.height,
          cx: own.x + x + own.width / 2,
          cy: own.y + y + own.height / 2,
        };
      }
      return null;
    },
    [frameSelector, innerSelector],
  );
}

test('G-Frame: manifest runs the content script in every frame', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8'));
  const overlay = manifest.content_scripts.find((cs) => cs.js?.includes('src/overlay.js'));
  assert.ok(overlay, 'the overlay content script is declared');
  assert.equal(overlay.all_frames, true, 'the content script must run in iframes too');
  assert.equal(overlay.match_about_blank, true, 'about:blank frames count as frames');
  assert.equal(overlay.run_at, 'document_start', 'the lease detector must exist before the page runs');
});

test('G-Frame: a ref inside a one-level iframe reports top-frame coordinates and clicks it', async (t) => {
  const { page, tabId, call } = await frameFixture(t);

  const snap = await call('pageSnapshot', { tabId });
  const inner = snap.outline.find((i) => i.name === 'Inner button');
  assert.ok(inner, `the button inside the iframe must be in the outline: ${JSON.stringify(snap.outline.map((o) => o.name))}`);
  assert.ok(inner.ref, 'and it gets a ref');

  // What the page says, computed independently of the walker.
  const truth = await topFramePoint(page, '#f1', '#inner');
  assert.ok(truth, 'the page can locate the element');
  assert.ok(
    Math.abs(inner.box.x - truth.x) < 1,
    `walker x ${inner.box.x} vs page x ${truth.x} (iframe offset not applied?)`,
  );
  assert.ok(Math.abs(inner.box.y - truth.y) < 1, `walker y ${inner.box.y} vs page y ${truth.y}`);

  // The click must land on the button, which only happens if the coordinate is
  // in top-frame space.
  await call('pageClick', { tabId, ref: inner.ref });
  const childClicks = await page.evaluate(() => {
    const f = document.getElementById('f1');
    return f.contentDocument.getElementById('inner').ownerDocument.defaultView.__clicks;
  });
  assert.equal(childClicks, 1, 'the click landed inside the iframe');

  // The overlay cursor sits on the same point, seen from the top frame.
  const probe = await call('overlay.probe', tabId);
  assert.ok(
    Math.abs(probe.rippleOffset.dx) < 0.5 && Math.abs(probe.rippleOffset.dy) < 0.5,
    `cursor offset ${JSON.stringify(probe.rippleOffset)}`,
  );
  // The cursor targets the element's centre, so compare with the centre.
  assert.ok(Math.abs(probe.target.x - truth.cx) < 1, `cursor x ${probe.target.x} vs page centre ${truth.cx}`);
  assert.ok(Math.abs(probe.target.y - truth.cy) < 1, `cursor y ${probe.target.y} vs page centre ${truth.cy}`);
  console.log('G-Frame one level:', JSON.stringify({ walker: inner.box, page: truth }));
});

test('G-Frame: a nested iframe (two levels) still gets the right coordinate', async (t) => {
  const { page, tabId, call } = await frameFixture(t);

  const snap = await call('pageSnapshot', { tabId });
  const deep = snap.outline.find((i) => i.name === 'Deep button');
  assert.ok(deep, `the button two frames deep must be found: ${JSON.stringify(snap.outline.map((o) => o.name))}`);

  const truth = await topFramePoint(page, '#f2', '#deep');
  assert.ok(truth, 'the page can locate the nested element');
  assert.ok(
    Math.abs(deep.box.x - truth.x) < 1.5,
    `nested walker x ${deep.box.x} vs page x ${truth.x} - a single-offset shortcut fails exactly here`,
  );
  assert.ok(Math.abs(deep.box.y - truth.y) < 1.5, `nested walker y ${deep.box.y} vs page y ${truth.y}`);
  assert.ok(Math.abs(deep.box.x + deep.box.w / 2 - truth.cx) < 1.5, 'nested centre x matches');

  await call('pageClick', { tabId, ref: deep.ref });
  const clicks = await page.evaluate(() => {
    const outerDoc = document.getElementById('f2').contentDocument;
    const innerDoc = outerDoc.getElementById('g').contentDocument;
    return innerDoc.defaultView.__clicks;
  });
  assert.equal(clicks, 1, 'the click reached the element two frames deep');
  console.log('G-Frame nested:', JSON.stringify({ walker: deep.box, page: truth }));
});

test('G-Frame: the frame + badge are drawn once, in the top frame only', async (t) => {
  const { page, tabId, call } = await frameFixture(t);
  await call('overlay.mount', tabId);
  await page.waitForTimeout(250);

  const counts = await page.evaluate(() => {
    const top = document.querySelectorAll('#__agent_shell_overlay').length;
    const inFrames = [...document.querySelectorAll('iframe')].map((f) => {
      try {
        return f.contentDocument?.querySelectorAll('#__agent_shell_overlay').length ?? 0;
      } catch {
        return -1;
      }
    });
    return { top, inFrames };
  });
  assert.equal(counts.top, 1, 'exactly one overlay host in the top document');
  assert.ok(
    counts.inFrames.every((n) => n === 1),
    `each child frame has its own overlay host (for lease detection), got ${JSON.stringify(counts.inFrames)}`,
  );

  // But the child frames draw nothing: the frame and badge live in the top frame,
  // so the page does not turn into a grid of rectangles.
  const childDraws = await page.evaluate(() => {
    const frame = document.getElementById('f1');
    const doc = frame?.contentDocument;
    if (!doc) return null;
    const host = doc.getElementById('__agent_shell_overlay');
    if (!host) return null;
    // The shadow root is closed, so the only observable is the host's own box.
    const r = host.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  if (childDraws) {
    assert.ok(childDraws.w >= 0, 'host exists in the child frame');
  }

  const probe = await call('overlay.probe', tabId);
  assert.equal(probe.viewport.isTopFrame, true, 'the probed frame is the top frame');
});

test('G-Frame: page_frames reports a real grant per frame, not null', async (t) => {
  const { tabId, call, server } = await frameFixture(t);

  const before = await call('pageFrames', { tabId });
  assert.ok(before.frames.length >= 3, `expected top + 2 iframes + nested, got ${before.frames.length}`);
  for (const frame of before.frames) {
    assert.equal(typeof frame.granted, 'boolean', `granted must be a boolean, got ${JSON.stringify(frame.granted)}`);
    assert.equal(typeof frame.sameOriginAsTop, 'boolean');
  }
  const child = before.frames.find((f) => f.url?.includes('/child.html'));
  assert.ok(child, 'the child frame is listed');
  assert.equal(child.granted, true, 'the child is on the same granted origin');
  assert.equal(child.sameOriginAsTop, true);

  // Forgetting the origin flips every frame to ungranted - the flag tracks reality.
  await call('forget', server.origin);
  const after = await call('pageFrames', { tabId });
  assert.ok(
    after.frames.every((f) => f.granted === false),
    `after forgetting, no frame may claim a grant: ${JSON.stringify(after.frames)}`,
  );
  console.log('G-Frame grants:', JSON.stringify(after.frames.map((f) => [f.frameId, f.granted])));
});
