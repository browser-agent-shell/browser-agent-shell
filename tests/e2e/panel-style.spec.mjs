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

test('G-PanelStyle: the setup block shows the install path this machine can use', async (t) => {
  // The panel used to offer only `git clone`. That is the path almost nobody
  // takes: a person who installed the extension from a store wants one line, not a
  // repository. This gate pins the packaged path, the trust step Homebrew 7
  // requires, and the fact that the block adapts to the platform.
  const fx = await fixture({ html: '<body><h1>setup</h1></body>', viewport: { width: 900, height: 700 } });
  t.after(() => fx.close());

  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(900);

  const seen = await panel.evaluate(() => ({
    setupShown: !document.getElementById('setup')?.hidden,
    cmd: document.getElementById('setup-cmd')?.textContent ?? '',
    platform: navigator.userAgentData?.platform ?? navigator.platform ?? '',
    guideHref: document.getElementById('setup-guide')?.getAttribute('href') ?? null,
  }));

  assert.equal(seen.setupShown, true, 'with no daemon in this fixture the setup block must be shown');
  assert.equal(seen.guideHref, 'setup.html', 'the block links to the full guide');

  if (/mac/i.test(seen.platform)) {
    // Order matters: tapping, then trusting, then installing. Tapping and installing
    // without trusting fails on Homebrew 7 with "Refusing to load formula".
    const lines = seen.cmd.split('\n').map((line) => line.trim()).filter(Boolean);
    const tap = lines.findIndex((l) => l.startsWith('brew tap browser-agent-shell/browser-agent-shell'));
    const trust = lines.findIndex((l) => l.startsWith('brew trust browser-agent-shell/browser-agent-shell'));
    const install = lines.findIndex((l) => l.startsWith('brew install browser-agent-shell'));
    const setup = lines.findIndex((l) => l === 'browser-agent-shell-setup');

    assert.ok(tap >= 0, `no brew tap line: ${JSON.stringify(lines)}`);
    assert.ok(trust > tap, `brew trust must follow brew tap: ${JSON.stringify(lines)}`);
    assert.ok(install > trust, `brew install must follow brew trust: ${JSON.stringify(lines)}`);
    assert.ok(setup > install, `the setup step must follow the install: ${JSON.stringify(lines)}`);
  } else {
    assert.match(seen.cmd, /sh install\.sh/, `the clone path is missing: ${seen.cmd}`);
  }

  // The guide has to name the trust step too, or someone reading it instead of the
  // panel hits the same wall with no explanation.
  const guide = fs.readFileSync(path.join(EXT_PATH, 'src', 'setup.html'), 'utf8');
  assert.match(guide, /brew trust browser-agent-shell\/browser-agent-shell/, 'the guide omits brew trust');
  assert.match(guide, /browser-agent-shell-setup/, 'the guide omits the setup command');
  assert.match(guide, /does not create the pairing secret/, 'the guide must not imply the installer makes the secret');

  console.log('G-PanelStyle setup:', JSON.stringify({ platform: seen.platform, lines: seen.cmd.split('\n').length }));
});

test('G-PanelStyle: the product is named Browser Agent Shell wherever a person sees it', async (t) => {
  // The manifest name is what Chrome prints in the toolbar, on the extensions page
  // and in the Web Store listing. It used to be the repository slug, which reads as
  // a file path rather than a product.
  //
  // Command and package identifiers keep the lowercase form deliberately: renaming
  // `browser-agent-shell-setup` would break the instructions that use it, and a
  // package name is not a display name.
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'Browser Agent Shell', `manifest name is "${manifest.name}"`);
  assert.equal(manifest.action.default_title, 'Browser Agent Shell');

  const fx = await fixture({ html: '<body><h1>name</h1></body>', viewport: { width: 900, height: 600 } });
  t.after(() => fx.close());

  const manifestName = await fx.sw.evaluate(() => chrome.runtime.getManifest().name);
  assert.equal(manifestName, 'Browser Agent Shell', 'Chrome reads the renamed manifest');

  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 700 });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  assert.equal(await panel.title(), 'Browser Agent Shell', 'the panel title is the product name');

  const guide = await fx.env.context.newPage();
  await guide.goto(`chrome-extension://${EXT_ID}/src/setup.html`, { waitUntil: 'domcontentloaded' });
  assert.match(await guide.textContent('h1'), /Browser Agent Shell/, 'the guide heading is the product name');

  // The README opens with the same name, not the slug.
  const readme = fs.readFileSync(path.join(EXT_PATH, '..', 'README.md'), 'utf8');
  assert.match(readme.split('\n')[0], /^# Browser Agent Shell$/, 'the README starts with the product name');

  console.log('G-PanelStyle name:', JSON.stringify({ manifestName, panel: await panel.title() }));
});

test('G-PanelStyle: the icon set ships at every size, in one colour, legible at 16', async (t) => {
  // Chrome picks the size it needs from the manifest's four entries. A missing or
  // mismatched file is a blank square in the toolbar, which nothing else catches:
  // the extension still loads and every gate still passes.
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8'));
  const declared = manifest.icons ?? {};

  for (const size of ['16', '32', '48', '128']) {
    const rel = declared[size];
    assert.ok(rel, `manifest declares no icon for ${size}`);
    const file = path.join(EXT_PATH, rel);
    assert.ok(fs.existsSync(file), `manifest points at a missing file: ${rel}`);

    // The declared size has to be the real size. A 128 drawn into a 16 slot shows
    // as a blur, and Chrome will not say so.
    const { execFileSync } = await import('node:child_process');
    const dims = execFileSync('magick', ['identify', '-format', '%wx%h', file], { encoding: 'utf8' }).trim();
    assert.equal(dims, `${size}x${size}`, `${rel} is ${dims}, manifest says ${size}`);
  }

  // One colour across the set, read from the pixels rather than matched against a
  // list. A whitelist would report "other" for any colour a future edit chose and
  // then compare nothing; this reads the actual stroke colour.
  const { execFileSync } = await import('node:child_process');
  const strokeColour = (file) => {
    // Read every pixel, keep the opaque ones, and take the most frequent colour:
    // that is the stroke. Matching against a known hex would report "other" for any
    // colour a future edit picked, and then compare nothing at all.
    const hist = execFileSync('magick', [file, '-depth', '8', 'txt:-'], { encoding: 'utf8' });
    const counts = new Map();
    for (const line of hist.split('\n').slice(1)) {
      const hex = /#([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?/.exec(line);
      if (!hex) continue;
      const alpha = hex[2] ? parseInt(hex[2], 16) : 255;
      if (alpha < 200) continue; // transparent, or anti-aliasing at the edge
      const key = `#${hex[1].toUpperCase()}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    return { colour: sorted[0]?.[0] ?? null, pixels: sorted[0]?.[1] ?? 0 };
  };

  const inks = { 16: strokeColour(path.join(EXT_PATH, declared['16'])), 128: strokeColour(path.join(EXT_PATH, declared['128'])) };
  assert.ok(inks['16'].colour, 'no opaque stroke colour found at 16 px');
  assert.ok(inks['128'].colour, 'no opaque stroke colour found at 128 px');
  assert.equal(
    inks['16'].colour,
    inks['128'].colour,
    `the icon changes colour between sizes: ${inks['16'].colour} vs ${inks['128'].colour}`,
  );

  // And that colour has to be visible on Chrome's dark toolbar. 3:1 is the floor
  // for a graphic; the overlay's #0C5C8C reaches only 2.24 there.
  const lum = (hex) => {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i + 1, i + 3), 16) / 255);
    const f = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const colour = inks['128'].colour;
  const onDark = contrast(colour, '#202124');
  const onLight = contrast(colour, '#ffffff');
  assert.ok(onDark >= 3, `icon colour ${colour} is ${onDark.toFixed(2)}:1 on Chrome's dark toolbar, below 3:1`);
  assert.ok(onLight >= 3, `icon colour ${colour} is ${onLight.toFixed(2)}:1 on a light toolbar, below 3:1`);

  console.log('G-PanelStyle icon:', JSON.stringify({ inks, onDark: +onDark.toFixed(2), onLight: +onLight.toFixed(2) }));
});

test('G-PanelStyle: the icon fills its canvas, so it does not look smaller than its neighbours', async (t) => {
  // Reported from the extensions page: the icon looked smaller than the extension
  // next to it. Cause was padding, not drawing: at 7% a side the glyph filled 85% of
  // a 48 px canvas, and Chrome draws every icon in the same 48 px box, so the
  // difference is visible side by side.
  const { execFileSync } = await import('node:child_process');
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8'));

  for (const [size, fill] of [['48', 0.9], ['128', 0.9], ['32', 0.85], ['16', 0.85]]) {
    const file = path.join(EXT_PATH, manifest.icons[size]);
    const dims = execFileSync('identify', ['-format', '%w %h', file], { encoding: 'utf8' }).trim().split(' ').map(Number);

    // Bounding box of the non-transparent pixels.
    const glyph = execFileSync(
      'magick',
      [file, '-trim', '-format', '%w %h', 'info:'],
      { encoding: 'utf8' },
    ).trim().split(' ').map(Number);

    const ratio = Math.max(glyph[0] / dims[0], glyph[1] / dims[1]);
    assert.ok(
      ratio >= fill,
      `icon${size}: the glyph fills ${(ratio * 100).toFixed(0)}% of the canvas, below the ${(fill * 100).toFixed(0)}% floor. ` +
        'Chrome boxes every icon the same, so a padded one reads as a smaller icon.',
    );
  }

  console.log('G-PanelStyle icon fill: ok');
});

test('G-PanelStyle: the setup block offers Windows a path that exists on Windows', async (t) => {
  // "trong extension chưa có cài đặt cho windows à??" It showed Homebrew everywhere,
  // and Windows has no Homebrew and no NativeMessagingHosts folder. The panel now
  // reads the platform and offers the registry installer there.
  //
  // navigator.platform is stubbed rather than the real machine: the gate runs on
  // macOS and the point is what a Windows user would see.
  const fx = await fixture({ html: '<body><h1>win</h1></body>', viewport: { width: 900, height: 700 } });
  t.after(() => fx.close());

  const panel = await fx.env.context.newPage();
  await panel.setViewportSize({ width: 380, height: 900 });
  await panel.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32', configurable: true });
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
  });
  await panel.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForTimeout(900);

  const seen = await panel.evaluate(() => ({
    cmd: document.getElementById('setup-cmd')?.textContent ?? '',
    note: document.getElementById('setup-step1-note')?.textContent ?? '',
    shown: !document.getElementById('setup')?.hidden,
  }));

  assert.equal(seen.shown, true, 'the setup block is shown when no daemon is reachable');
  assert.match(seen.cmd, /install-windows\.ps1/, `Windows must be offered the PowerShell installer: ${seen.cmd}`);
  assert.match(seen.cmd, /powershell/i, 'and the command that runs it');
  assert.doesNotMatch(seen.cmd, /brew/, `no Homebrew on Windows: ${seen.cmd}`);
  assert.match(seen.note, /winget/i, 'and how to get Node, since there is no brew dependency to pull it in');

  // The macOS path must still be the Homebrew one, so the branch did not overwrite it.
  const mac = await fx.env.context.newPage();
  await mac.setViewportSize({ width: 380, height: 900 });
  await mac.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true });
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
  });
  await mac.goto(`chrome-extension://${EXT_ID}/src/panel.html`, { waitUntil: 'domcontentloaded' });
  await mac.waitForTimeout(900);
  const macCmd = await mac.evaluate(() => document.getElementById('setup-cmd')?.textContent ?? '');
  assert.match(macCmd, /brew install browser-agent-shell/, `macOS must keep Homebrew: ${macCmd}`);
  assert.doesNotMatch(macCmd, /powershell/, 'and must not be offered the Windows script');

  console.log('G-PanelStyle platform:', JSON.stringify({ windows: seen.cmd.split('\n').pop(), mac: macCmd.split('\n')[0] }));
});
