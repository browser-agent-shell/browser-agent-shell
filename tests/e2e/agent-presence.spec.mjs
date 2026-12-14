// The agent must be visible on screen, and invisible in its own screenshots.
//
// Two requirements that pull in opposite directions, reported together:
//
//   1. "overlay có border nhưng không có vùng màu giao thoa gradient mờ dần" - a
//      border alone did not read as "the agent is working". The tint was there at
//      0.17 alpha over 44 px, which on a light page is invisible; and nothing moved,
//      so an idle-looking frame and a working agent looked the same.
//   2. "chụp page để view thì không bị chụp kèm theo lớp overlay" - the overlay is
//      real DOM in the page, so a screenshot of the page contained it. The agent
//      then had its own border and badge in the picture it reasons about.
//
// The pixel assertions below decode the PNG. Reading back the overlay's own state
// would only prove what the extension set, not what the image contains.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './_fixture.mjs';
import { decodePng, looksLikeOverlay } from './_png.mjs';

// A page with no colour of its own, so any blue in a screenshot can only be ours.
const WHITE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>presence</title>
<style>html,body{margin:0;height:100%;background:#FFFFFF}</style></head>
<body><button id="b" style="position:absolute;left:40px;top:40px">Press me</button></body></html>`;

async function setup(t) {
  const fx = await fixture({ html: WHITE, viewport: { width: 1000, height: 700 } });
  await fx.call('overlay.mount', fx.tabId);
  await fx.call('overlay.move', fx.tabId, { x: 400, y: 300, mode: 'immediate' });
  t.after(() => fx.close());
  return fx;
}

test('G-Presence 1: the frame carries one tint that fades inward from every edge', async (t) => {
  const fx = await setup(t);
  const probe = await fx.call('overlay.probe', fx.tabId);

  assert.equal(probe.veil.present, true, 'the veil element must exist');
  // One shape, not a stack. Four gradients were two bugs in a row: they summed their
  // alpha where they overlapped, and when separated they still met at the corners
  // along four different fade axes, which reads as a crease.
  assert.equal(probe.veil.shapes, 1, `the veil is ${probe.veil.shapes} shapes; it must be one`);
  assert.match(probe.veil.blur ?? '', /blur/, `the veil is not blurred: ${probe.veil.blur}`);
  assert.doesNotMatch(probe.veil.stroke ?? '', /rgba\(0, 0, 0, 0\)|none/, 'the veil stroke is invisible');
  assert.ok(probe.veil.box.w > 0 && probe.veil.box.h > 0, `veil box is ${JSON.stringify(probe.veil.box)}`);

  // The tint must be the page's size, not a strip: it is a wash over the whole
  // viewport that only fades near the edges.
  assert.ok(
    Math.abs(probe.veil.box.w - probe.viewport.w) < 1,
    `veil is ${probe.veil.box.w} wide, viewport is ${probe.viewport.w}`,
  );
  assert.ok(
    Math.abs(probe.veil.box.h - probe.viewport.h) < 1,
    `veil is ${probe.veil.box.h} tall, viewport is ${probe.viewport.h}`,
  );

  // And it must not eat clicks. A tint that intercepts input would make the page
  // unusable while the agent is merely watching.
  const clickable = await fx.page.evaluate(() => {
    const el = document.elementFromPoint(400, 300);
    return el?.id ?? el?.tagName ?? null;
  });
  assert.notEqual(clickable, '__agent_shell_overlay', 'the veil must not be the hit-test target');
  console.log('G-Presence 1:', JSON.stringify({ shapes: probe.veil.shapes, stroke: probe.veil.stroke, blur: probe.veil.blur, box: probe.veil.box }));
});

test('G-Presence 2: only a running agent breathes', async (t) => {
  const fx = await setup(t);

  const running = await fx.call('overlay.probe', fx.tabId);
  assert.equal(running.frameAnimation, 'frame-breathe', `running frame animation was ${running.frameAnimation}`);
  assert.equal(running.veil.animation, 'veil-breathe', `running veil animation was ${running.veil.animation}`);

  // Paused and disconnected are states where the person has something to read or a
  // decision to make. A pulse there competes with the message.
  await fx.call('overlay.state', fx.tabId, 'paused', 'Paused by you');
  const paused = await fx.call('overlay.probe', fx.tabId);
  assert.equal(paused.frameAnimation, 'none', `paused frame still animating: ${paused.frameAnimation}`);
  assert.equal(paused.veil.animation, 'none', `paused veil still animating: ${paused.veil.animation}`);

  // Disconnected keeps its tint off the page entirely - red is a statement about a
  // tab, and a stopped agent has no business tinting one.
  await fx.call('overlay.state', fx.tabId, 'disconnected', 'Agent disconnected');
  const gone = await fx.call('overlay.probe', fx.tabId);
  assert.equal(gone.veil.box.w, 0, `disconnected still draws a ${gone.veil.box.w}px veil`);

  console.log('G-Presence 2:', JSON.stringify({ running: running.frameAnimation, paused: paused.frameAnimation, gone: gone.veil.box.w }));
});

test('G-Presence 3: a screenshot shows the page, never the overlay', async (t) => {
  const fx = await setup(t);

  // Confirm the overlay really is painted right now, so a clean screenshot cannot
  // be explained by the overlay being absent in the first place.
  const before = await fx.call('overlay.probe', fx.tabId);
  assert.equal(before.visible, true, 'precondition: the overlay is visible');

  const shot = await fx.call('pageScreenshot', { tabId: fx.tabId, format: 'png' });
  assert.ok(shot?.dataBase64, `no screenshot data: ${JSON.stringify(Object.keys(shot ?? {}))}`);
  const png = decodePng(shot.dataBase64);

  const blue = [...png.histogram().keys()].filter((key) => {
    const [r, g, b] = key.split(',').map(Number);
    return looksLikeOverlay({ r, g, b });
  });
  assert.deepEqual(blue, [], `overlay colours present in the screenshot: ${blue.slice(0, 6).join(' | ')}`);

  // The border sits on the outermost pixel row/column, so sample exactly there.
  const corners = [
    png.at(0, 0),
    png.at(png.width - 1, 0),
    png.at(0, png.height - 1),
    png.at(png.width - 1, png.height - 1),
  ];
  for (const px of corners) {
    assert.ok(!looksLikeOverlay(px), `a corner pixel is overlay blue: ${JSON.stringify(px)}`);
  }

  // Control: the same decoder, on a screenshot taken around our capture path.
  // Without this, a screenshot with no blue could mean "the overlay was suppressed"
  // or "the overlay was never drawn" or "the decoder finds nothing at all". This
  // proves the overlay really was on screen and that the detector sees it.
  const control = await fx.page.screenshot();
  const controlPng = decodePng(Buffer.from(control).toString('base64'));
  const controlBlue = [...controlPng.histogram().keys()].filter((key) => {
    const [r, g, b] = key.split(',').map(Number);
    return looksLikeOverlay({ r, g, b });
  });
  assert.ok(
    controlBlue.length > 0,
    'control failed: a raw screenshot of the same page must contain the overlay, or this test proves nothing',
  );

  // And the overlay comes back afterwards: hiding for a screenshot must not be a
  // one-way door that leaves the person without feedback.
  const after = await fx.call('overlay.probe', fx.tabId);
  assert.equal(after.suppressed, false, 'still suppressed after the capture');
  assert.equal(after.visible, true, 'overlay did not come back after the capture');
  assert.ok(after.frameBox?.w > 0, `frame box after capture: ${JSON.stringify(after.frameBox)}`);

  console.log('G-Presence 3:', JSON.stringify({ size: [png.width, png.height], blueColours: blue.length, controlBlue: controlBlue.length, corners }));
});

test('G-Presence 4: the veil bands do not stack on each other', async (t) => {
  const fx = await setup(t);
  const shot = await fx.call('pageScreenshot', { tabId: fx.tabId, format: 'png' });

  // The screenshot is taken through the product, which hides the overlay. So read
  // the veil's own paint from a raw capture instead.
  const raw = await fx.page.screenshot();
  const png = decodePng(Buffer.from(raw).toString('base64'));

  // On a white page the veil can only darken. Where four gradients overlap in a
  // corner the alpha stacks, so the corner goes markedly darker than the middle of
  // the same edge - which is exactly the banding that was reported.
  const at = (x, y) => png.at(Math.round(x), Math.round(y));
  const luminance = (px) => 0.2126 * px.r + 0.7152 * px.g + 0.0722 * px.b;

  const depth = 88;
  const midX = Math.round(png.width / 2);
  const midY = Math.round(png.height / 2);

  // Same distance from the top edge: once in the middle (one band), once in the
  // corner (one band, plus a side band if they overlap).
  const edgeMiddle = at(midX, depth / 2);
  const corner = at(depth / 2, depth / 2);

  const edgeLum = luminance(edgeMiddle);
  const cornerLum = luminance(corner);

  assert.ok(
    cornerLum >= edgeLum - 4,
    `the top-left corner is darker than the top edge at the same depth ` +
      `(${cornerLum.toFixed(1)} vs ${edgeLum.toFixed(1)}): the veil bands are stacking`,
  );

  // And nothing at all in the middle of the page: the veil is an edge treatment,
  // not a wash over the content the person is reading.
  const centre = at(midX, midY);
  assert.ok(
    Math.abs(luminance(centre) - 255) < 2,
    `the middle of the page is tinted (${JSON.stringify(centre)}); the veil should only touch the edges`,
  );

  console.log('G-Presence 4:', JSON.stringify({
    edgeLum: +edgeLum.toFixed(1),
    cornerLum: +cornerLum.toFixed(1),
    centreLum: +luminance(centre).toFixed(1),
  }));
});
