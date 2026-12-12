// G-Lease — when the user takes the mouse, the agent stops. B2, measured.
//
// The experiment reproduces the one from the plan: the agent drags a long path
// while a real OS mouse (cliclick, not CDP) moves across the page ten times. The
// measured facts behind the whole mechanism are re-asserted here rather than
// assumed:
//   * CDP drag moves carry buttons: 1;
//   * real OS moves carry buttons: 0;
//   * isTrusted is true for both, so it can never be the signal.
//
// Then the product claim: within 120 ms of the first human move the lease is
// YIELDED, no further point is dispatched, nothing the user did gets drawn, and
// the tool result says aborted — so the agent cannot quietly retry.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fixture } from './_fixture.mjs';

const CLICLICK = '/opt/homebrew/bin/cliclick';

const DRAG_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>lease page</title><style>html,body{margin:0;height:100%;background:#fff;overflow:hidden}</style></head>
<body><canvas id="c" width="1200" height="800"></canvas>
<script>
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = '#0b1f2a'; ctx.lineWidth = 3; ctx.lineCap = 'round';

  window.__drawn = [];       // points the page actually drew (buttons === 1)
  window.__seen = [];        // every pointermove the page saw
  window.__humanAt = null;   // page clock at the first buttons:0 move after arming
  window.__armed = false;
  window.__humanPoints = [];
  let prev = null;

  c.addEventListener('pointerdown', (e) => { prev = [e.clientX, e.clientY]; });

  c.addEventListener('pointermove', (e) => {
    window.__seen.push({ buttons: e.buttons, x: e.clientX, y: e.clientY, trusted: e.isTrusted });
    if (e.buttons === 0) {
      if (window.__armed) {
        if (window.__humanAt === null) window.__humanAt = Date.now();
        window.__humanPoints.push([e.clientX, e.clientY]);
      }
      prev = [e.clientX, e.clientY];
      return;
    }
    if (e.buttons === 1 && prev) {
      window.__drawn.push([e.clientX, e.clientY]);
      ctx.beginPath();
      ctx.moveTo(prev[0], prev[1]);
      ctx.lineTo(e.clientX, e.clientY);
      ctx.stroke();
      prev = [e.clientX, e.clientY];
    }
  });

  c.addEventListener('pointerup', (e) => {
    window.__seen.push({ buttons: e.buttons, x: e.clientX, y: e.clientY, trusted: e.isTrusted, type: 'pointerup' });
    prev = null;
  });
</script></body></html>`;

const hasCliclick = fs.existsSync(CLICLICK);

// This gate is the one exception to the headless default: it moves the *real* OS
// mouse with cliclick, and a headless window has no window for the pointer to
// cross. Everything else runs headless so a gate run stays silent.
//
// It also does NOT pre-acquire the lease before a drag: `pageDrag` acquires for
// itself, immediately before dispatching. Acquiring earlier widens the window in
// which an unrelated mouse movement over the freshly-opened window can yield the
// lease, which is a property of the test setup, not of the product.
const HEADFUL = { headless: false };

test('G-Lease: real OS mouse mid-drag aborts the agent within 120 ms', { skip: !hasCliclick && 'cliclick not installed' }, async (t) => {
  const fx = await fixture({ html: DRAG_PAGE, viewport: { width: 1280, height: 860 }, ...HEADFUL });
  t.after(() => fx.close());

  // Put the window somewhere the OS pointer can actually reach.
  //
  // Measured on this machine: a freshly launched headful window sits at
  // left:-203, top:-1028 — off the visible desktop. cliclick then moves the real
  // pointer over whatever *is* on screen (usually the person's own Chrome), the
  // test page receives none of it, and the gate fails claiming the product ignored
  // a takeover that never reached it. That was this gate's failure, not a
  // regression in the overlay.
  const cdp = await fx.env.context.newCDPSession(fx.page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', {
    windowId,
    bounds: { left: 40, top: 40, width: 1280, height: 860, windowState: 'normal' },
  });
  await fx.page.waitForTimeout(300);

  await fx.call('overlay.mount', fx.tabId);

  // Where the human's mouse will travel: far from the agent's path.
  const humanPath = Array.from({ length: 10 }, (_, i) => ({ x: 900 + i * 15, y: 600 + i * 8 }));
  const agentPath = Array.from({ length: 90 }, (_, i) => ({ x: 120 + i * 5, y: 200 + Math.round(30 * Math.sin(i / 8)) }));

  await fx.page.evaluate(() => {
    window.__armed = true;
  });

  const dragPromise = fx.call('pageDrag', { tabId: fx.tabId, points: agentPath, stepDelayMs: 12 });

  // Let the drag get going, then have the person take the mouse.
  await fx.page.waitForTimeout(250);
  for (const p of humanPath) {
    execFileSync(CLICLICK, [`m:${p.x},${p.y}`]);
    await fx.page.waitForTimeout(12);
  }

  const result = await dragPromise;
  await fx.page.waitForTimeout(150);

  const observed = await fx.page.evaluate(() => ({
    drawn: window.__drawn,
    seen: window.__seen,
    humanAt: window.__humanAt,
    humanPoints: window.__humanPoints,
  }));
  const log = await fx.call('log');
  const state = await fx.call('lease.state');

  // ── precondition: the person's pointer really did reach this page ──────────
  // Without this, a failed abort is indistinguishable from "the OS sent the moves
  // to another window", and the gate would blame the product for the desktop.
  assert.ok(
    observed.humanPoints.length > 0,
    `the OS pointer never reached the test page (${observed.humanPoints.length} moves seen); ` +
      'the window is not where cliclick is aiming, so this run cannot judge the lease',
  );

  // ── the delivery itself ────────────────────────────────────────────────────
  // Guards a regression where the overlay read the move as human, built the
  // message, and `sendMessage` failed — silently, because the only handling was
  // `() => void chrome.runtime.lastError`. The lease then stayed HELD while the
  // person was dragging: exactly the failure this file exists to prevent.
  const inputProbe = await fx.call('overlay.probe', fx.tabId);
  assert.equal(
    inputProbe.inputTally.sendFailed,
    0,
    `human-input failed to reach the worker: ${inputProbe.inputTally.lastError}`,
  );
  assert.ok(inputProbe.inputTally.human >= 1, `no move was classified as human: ${JSON.stringify(inputProbe.inputTally)}`);

  // ── the tool result ────────────────────────────────────────────────────────
  assert.equal(result.aborted, true, 'the drag must report aborted, not pretend it finished');
  assert.equal(result.reason, 'lease-lost');
  assert.ok(result.at, 'the abort names the point it stopped at');
  assert.equal(result.ok, false);

  // ── no further dispatch after the abort ────────────────────────────────────
  const abortIndex = agentPath.findIndex((p) => p.x === result.at.x && p.y === result.at.y);
  assert.ok(abortIndex > 0, 'abort happened partway along the path');
  assert.ok(abortIndex < agentPath.length - 1, 'abort happened before the agent finished');
  assert.ok(
    observed.drawn.length <= abortIndex + 1,
    `page drew ${observed.drawn.length} points but only ${abortIndex + 1} were dispatched before the abort`,
  );
  assert.ok(
    observed.drawn.length >= 5,
    `the drag should have made real progress before the takeover, drew ${observed.drawn.length}`,
  );

  // ── no stray segments from the human's coordinates ─────────────────────────
  const nearHuman = observed.drawn.filter(([x, y]) =>
    observed.humanPoints.some(([hx, hy]) => Math.hypot(x - hx, y - hy) < 6),
  );
  assert.equal(nearHuman.length, 0, `the human's mouse produced ${nearHuman.length} drawn segments`);

  // ── the measured signals, re-asserted ──────────────────────────────────────
  assert.ok(observed.seen.some((e) => e.buttons === 1), 'agent drag moves carry buttons: 1');
  assert.ok(observed.seen.some((e) => e.buttons === 0), 'human moves carry buttons: 0');
  assert.ok(observed.seen.every((e) => e.trusted), 'both sources are trusted — isTrusted is not the signal');

  // ── the lease state and latency ────────────────────────────────────────────
  assert.equal(state.state, 'YIELDED', `lease should be YIELDED, was ${state.state}`);
  assert.equal(state.held, false);

  const humanInput = log.find((e) => e.step === 'human-input' && e.tabId === fx.tabId);
  assert.ok(humanInput, 'the human input was recorded');
  assert.equal(humanInput.kind, 'pointermove');
  assert.ok(observed.humanAt !== null, 'page saw the human move');
  const latencyMs = humanInput.at ? new Date(humanInput.at).getTime() - observed.humanAt : Infinity;
  assert.ok(
    latencyMs <= 120,
    `agent took ${latencyMs} ms to react to the human's first move (limit 120 ms)`,
  );

  const yieldEntries = state.yields ?? [];
  assert.ok(
    yieldEntries.some((y) => /pointermove/.test(y.reason)),
    `lease audit should name the signal, got ${JSON.stringify(yieldEntries)}`,
  );

  // The overlay must say the agent stopped because the user touched it.
  const probe = await fx.call('overlay.probe', fx.tabId);
  assert.equal(probe.state, 'paused');
  assert.match(probe.label, /Paused/);

  console.log('G-Lease:', JSON.stringify({
    latencyMs,
    dispatchedBeforeAbort: abortIndex,
    drawnPoints: observed.drawn.length,
    humanMoves: observed.humanPoints.length,
    state: state.state,
    label: probe.label,
  }));
});

test('G-Lease: after 600 ms idle the agent may ask again, and does not retry on its own', async (t) => {
  const fx = await fixture({ html: DRAG_PAGE, viewport: { width: 1280, height: 860 } });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  // Simulate the human having just stopped: the lease is YIELDED.
  await fx.call('lease.acquire', 'test');
  await fx.call('lease.yield', 'pointermove');

  const immediate = await fx.call('lease.acquire', 'retry');
  assert.equal(immediate.ok, false, 'the agent must not grab control back immediately');
  assert.equal(immediate.reason, 'user-active');

  await fx.page.waitForTimeout(700);
  const later = await fx.call('lease.acquire', 'retry');
  assert.equal(later.ok, true, 'after the idle hold-off the agent may ask again');
  assert.equal(later.state, 'HELD');
});

test('G-Lease: an aborted drag never leaves the mouse button pressed', async (t) => {
  const fx = await fixture({ html: DRAG_PAGE, viewport: { width: 1280, height: 860 } });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  const points = Array.from({ length: 40 }, (_, i) => ({ x: 200 + i * 4, y: 250 }));
  const dragPromise = fx.call('pageDrag', { tabId: fx.tabId, points, stepDelayMs: 10 });
  await fx.page.waitForTimeout(120);
  // Prove the release path even without a physical mouse: hand control back.
  await fx.call('lease.yield', 'pointerdown');
  const result = await dragPromise;

  assert.equal(result.aborted, true);
  const seen = await fx.page.evaluate(() => window.__seen);

  // The release must reach the page: a pointerup with buttons: 0. Otherwise the
  // page (and any canvas drag) would be left mid-stroke forever.
  const releases = seen.filter((e) => e.type === 'pointerup');
  assert.equal(releases.length, 1, `expected exactly one pointerup, got ${releases.length}`);
  assert.equal(releases[0].buttons, 0, 'the release carries buttons: 0');

  // After the release, the agent must not dispatch a single further point.
  const upIndex = seen.findIndex((e) => e.type === 'pointerup');
  const afterRelease = seen.slice(upIndex + 1).filter((e) => e.buttons === 1);
  assert.equal(afterRelease.length, 0, `agent dispatched ${afterRelease.length} points after releasing`);
});

test('G-Lease: after the person stops, the agent resumes on its next action', async (t) => {
  // The product decision (chosen by the user): the agent may take control back once
  // the person has been idle for USER_IDLE_MS. It never resumes mid-stroke — the
  // drag still aborts — but a later action does continue.
  const fx = await fixture({
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>resume</title>
<style>html,body{margin:0;font:14px system-ui}#b{position:absolute;left:200px;top:200px;width:160px;height:44px}</style>
</head><body><button id="b">Press</button>
<script>window.__clicks = 0; document.getElementById('b').addEventListener('click', () => { window.__clicks++; });</script>
</body></html>`,
    viewport: { width: 1280, height: 860 },
  });
  t.after(() => fx.close());
  await fx.call('overlay.mount', fx.tabId);

  const snap = await fx.call('pageSnapshot', { tabId: fx.tabId });
  const button = snap.outline.find((i) => i.role === 'button');
  assert.ok(button, 'the page has a pressable button');

  // Simulate the person taking over.
  await fx.call('lease.yield', 'pointermove');
  let state = await fx.call('lease.state');
  assert.equal(state.state, 'YIELDED');

  // Immediately: still the person's.
  let refused = null;
  try {
    await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  } catch (err) {
    refused = err;
  }
  assert.ok(refused, 'the agent must not grab control instantly');
  assert.match(String(refused.message), /LEASE_LOST/);

  // After the idle window: the same action goes through, without the person
  // pressing Resume.
  await fx.page.waitForTimeout(750);
  const clicked = await fx.call('pageClick', { tabId: fx.tabId, ref: button.ref });
  assert.ok(clicked.ok, 'after idle the agent resumes by itself');
  assert.equal(await fx.page.evaluate(() => window.__clicks ?? 0), 1, 'and the click landed');

  state = await fx.call('lease.state');
  assert.ok(['IDLE', 'HELD'].includes(state.state), `state after the action: ${state.state}`);
  const log = await fx.call('log');
  assert.ok(
    log.some((e) => e.step === 'lease-acquired' && /retry|page_click/.test(e.reason ?? '')),
    'the resumption is logged',
  );
});
