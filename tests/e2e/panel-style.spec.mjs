// The panel's visual contract, asserted so it cannot drift back.
//
// Two rules came from the person using it:
//   "tránh sử dụng emoji AI SLOP... cần icon thì vẽ svg"
//   "tránh sử dụng Dấu ngang dài... kể cả các comment trong code"
//
// Both are the kind of rule that decays silently: one emoji added for convenience,
// one long dash typed out of habit, and the surface starts looking generated. This
// file reads the shipped source, so the check is about what ships rather than about
// what a test happens to render.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EXT_PATH, EXT_ID } from './_harness.mjs';
import { fixture } from './_fixture.mjs';

// Scope grew from the panel to the whole shipped extension and its tests, because
// the rule is about how the code reads, not about one surface: "tránh sử dụng Dấu
// ngang dài... kể cả các comment trong code".
const EXT_SRC = path.join(EXT_PATH, 'src');
const TEST_DIR = path.dirname(new URL(import.meta.url).pathname);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|mjs|css|html|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const SCANNED = [
  ...walk(EXT_SRC),
  ...walk(TEST_DIR).filter((file) => !/panel-style\.spec\.mjs$/.test(file)),
];

// Pictographic ranges. Deliberately not a general "non-ASCII" test: the panel
// legitimately contains accented prose and typographic quotes.
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FA}]/u;

test('G-PanelStyle: no emoji and no long dash in the extension or its tests', () => {
  const problems = [];
  for (const full of SCANNED) {
    const file = path.relative(EXT_PATH, full) || path.relative(process.cwd(), full);
    const source = fs.readFileSync(full, 'utf8');
    source.split('\n').forEach((line, index) => {
      if (EMOJI.test(line)) problems.push(`${file}:${index + 1} emoji: ${line.trim().slice(0, 70)}`);
      if (line.includes('\u2014')) problems.push(`${file}:${index + 1} long dash: ${line.trim().slice(0, 70)}`);
    });
  }
  assert.deepEqual(problems, [], problems.join('\n'));
  console.log(`G-PanelStyle: ${SCANNED.length} files are free of emoji and long dashes`);
});

test('G-PanelStyle: every mark in the rendered panel is an SVG, not a character', async (t) => {
  const fx = await fixture({
    html: '<body style="margin:0"><h1>a page</h1><button>Press me</button></body>',
    viewport: { width: 900, height: 700 },
  });
  t.after(() => fx.close());

  // Produce marks to look at: a plan with one step in each state, and a log with a
  // success and a refusal.
  await fx.call('updatePlan', {
    steps: [
      { title: 'Read the page', status: 'done' },
      { title: 'Find the button', status: 'active' },
      { title: 'Fill the form', status: 'pending' },
    ],
  });
  await fx.call('pageSnapshot', { tabId: fx.tabId });
  await fx.call('pageClick', { tabId: fx.tabId, x: 120, y: 120 }).catch(() => {});
  await fx.call('pageClick', { tabId: fx.tabId, ref: 'e999' }).catch(() => {});

  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(1200);

  const seen = await panel.evaluate(() => {
    const all = document.body.textContent ?? '';
    const planRows = [...document.querySelectorAll('#plan li')];
    const logRows = [...document.querySelectorAll('#actions tbody tr')];
    return {
      emojiInText: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u.test(all),
      longDashInText: all.includes('\u2014'),
      planIcons: planRows.map((li) => li.querySelectorAll('svg').length),
      logIcons: logRows.map((tr) => tr.querySelectorAll('td.mark svg').length),
      planText: planRows.map((li) => li.textContent.trim()),
      logOutcomes: logRows.map((tr) => tr.dataset.outcome),
    };
  });

  assert.equal(seen.emojiInText, false, 'an emoji reached the rendered text');
  assert.equal(seen.longDashInText, false, 'a long dash reached the rendered text');
  assert.ok(seen.planText.length >= 3, `the plan did not render: ${JSON.stringify(seen.planText)}`);
  assert.deepEqual(seen.planIcons, seen.planText.map(() => 1), 'every plan row carries exactly one SVG mark');
  assert.ok(seen.logOutcomes.length >= 2, `the log did not render: ${JSON.stringify(seen.logOutcomes)}`);
  assert.deepEqual(seen.logIcons, seen.logOutcomes.map(() => 1), 'every log row carries exactly one SVG mark');

  // And the marks carry no character at all: the cell's text is empty.
  const marksAreEmpty = await panel.evaluate(() =>
    [...document.querySelectorAll('#actions tbody td.mark, #plan li')].every(
      (el) => !/[\u2714\u2716\u26A0\u25B6\u293C\u00B7]/u.test(el.textContent ?? ''),
    ),
  );
  assert.equal(marksAreEmpty, true, 'a mark is still drawn as a character');

  console.log('G-PanelStyle:', JSON.stringify({ plan: seen.planText.length, log: seen.logOutcomes.length }));
});

test('G-PanelStyle: the state dot never contradicts the sentence beside it', async (t) => {
  // Shipped once: with no tab selected the dot took the red "disconnected" state
  // while the label still read "Agent is connected, idle". A red alarm next to a
  // reassurance is worse than no indicator at all, because the person believes the
  // colour first.
  const fx = await fixture({ html: '<body><h1>dot</h1></body>', viewport: { width: 900, height: 700 } });
  t.after(() => fx.close());

  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(500);

  const read = () =>
    panel.evaluate(() => {
      const dot = document.getElementById('dot');
      const state = dot?.dataset.state ?? null;
      const colour = dot ? getComputedStyle(dot).backgroundColor : null;
      return { state, colour, text: (document.getElementById('status')?.textContent ?? '').trim() };
    });

  const samples = [];
  samples.push({ when: 'target selected', ...(await read()) });

  // Stop clears the target, which is the state that used to paint red.
  await fx.call('stop');
  await panel.waitForTimeout(700);
  samples.push({ when: 'no target', ...(await read()) });

  for (const sample of samples) {
    const saysConnected = /connected|controlling|waiting|idle/i.test(sample.text);
    const isRed = sample.state === 'disconnected';
    assert.equal(
      saysConnected && isRed,
      false,
      `at "${sample.when}" the dot is ${sample.state} (red) while the label says "${sample.text}"`,
    );
    // And whatever state it is, the dot must actually be painted from the palette,
    // not left at the browser default.
    assert.match(sample.colour ?? '', /rgb|color/, `dot has no computed colour at "${sample.when}"`);
  }

  // Paused must read as paused in both places.
  await fx.call('resume');
  await fx.call('pause', { reason: 'gate' });
  await panel.waitForTimeout(700);
  const paused = await read();
  assert.equal(paused.state, 'paused', `paused dot state was ${paused.state}`);
  assert.match(paused.text, /paused/i, `paused label was "${paused.text}"`);
  samples.push({ when: 'paused', ...paused });

  // The case that actually shipped cannot be reached through the product's own
  // controls: `stop()` clears the target and pauses in one move, so the panel never
  // shows "no target while running". The original state came from computing the dot
  // and the label separately, which is a source-level decision, so it is checked at
  // the source: nothing may paint the red state.
  const panelSource = fs.readFileSync(path.join(EXT_PATH, 'src', 'panel.js'), 'utf8');
  const assignments = [...panelSource.matchAll(/dataset\.state\s*=\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(assignments.length > 0, 'expected the dot state to be assigned somewhere');
  for (const expr of assignments) {
    assert.doesNotMatch(
      expr,
      /disconnected/,
      `the red state is still reachable from the panel: ${expr}`,
    );
  }

  console.log('G-PanelStyle dot:', JSON.stringify(samples));
});
