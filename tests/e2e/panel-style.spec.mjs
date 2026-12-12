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

const PANEL_FILES = ['src/panel.js', 'src/panel.html', 'src/panel.css'];

// Pictographic ranges. Deliberately not a general "non-ASCII" test: the panel
// legitimately contains accented prose and typographic quotes.
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FA}]/u;

test('G-PanelStyle: no emoji and no long dash in the shipped panel source', () => {
  const problems = [];
  for (const file of PANEL_FILES) {
    const source = fs.readFileSync(path.join(EXT_PATH, file), 'utf8');
    source.split('\n').forEach((line, index) => {
      if (EMOJI.test(line)) problems.push(`${file}:${index + 1} emoji: ${line.trim().slice(0, 70)}`);
      if (line.includes('\u2014')) problems.push(`${file}:${index + 1} long dash: ${line.trim().slice(0, 70)}`);
    });
  }
  assert.deepEqual(problems, [], problems.join('\n'));
  console.log('G-PanelStyle: source is free of emoji and long dashes');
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
