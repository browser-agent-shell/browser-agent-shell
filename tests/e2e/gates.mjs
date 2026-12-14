// All gates, in one run, against whichever Chrome `CODEWHALE_CHROME` names.
//
// `npm run test:stable` sets CODEWHALE_CHROME=stable, so this file is how the
// phase 08 gate is executed: the same gates that pass on Chrome for Testing run
// against the user's stable Chrome, and the version is printed so the result can
// be recorded in docs/stable-verification.md.
//
// This file is deliberately NOT named *.spec.mjs: it imports every spec, and if it
// matched `tests/e2e/*.spec.mjs` then `npm run test:e2e` would run each gate twice,
// in parallel, competing for the OS mouse.
//
// Tests run serially (--test-concurrency=1 in the npm script). Every gate drives a
// real browser window and, for the lease, the real OS mouse - running two at once
// makes them compete for focus and the failures would be about the harness, not
// the product.

import assert from 'node:assert/strict';
import test from 'node:test';
import { chromeVersion, resolveChrome } from './_harness.mjs';

const channel = process.env.CODEWHALE_CHROME || 'testing';

test('gate run: the requested browser exists and is a Chromium build', () => {
  const executablePath = resolveChrome(channel);
  const version = chromeVersion(executablePath);
  console.log(`gates running on ${channel}: ${version} (${executablePath})`);
  // This used to require the word Chrome, which made the file unable to describe
  // anything else. Any Chromium build is a valid target now (Edge was measured), so the
  // assertion names the engines that matter: a WebKit or Gecko build would not have
  // chrome.debugger at all and every gate below would fail for the same reason.
  assert.match(
    version,
    /Chrome|Chromium|Edge|Brave|Vivaldi|OPR/,
    `could not read a Chromium version from ${executablePath}: ${version}`,
  );
  if (channel === 'stable') {
    assert.doesNotMatch(
      version,
      /for Testing/i,
      `the stable gate must not run on Chrome for Testing, got ${version}`,
    );
  }
});

// Importing a spec file registers its tests in this process, so one command runs
// the whole set against one channel.
const SPECS = [
  './smoke.spec.mjs',
  './trusted.spec.mjs',
  './snapshot-spa.spec.mjs',
  './stale-ref.spec.mjs',
  './overlay-align.spec.mjs',
  './click-through.spec.mjs',
  './shadow.spec.mjs',
  './tooltip.spec.mjs',
  './dialog.spec.mjs',
  './truncation.spec.mjs',
  './find.spec.mjs',
  './read-tools.spec.mjs',
  './iframe.spec.mjs',
  './focus.spec.mjs',
  './pointer.spec.mjs',
  './batch.spec.mjs',
  './browser-ux.spec.mjs',
  './policy.spec.mjs',
  './truthful.spec.mjs',
  './type-replace.spec.mjs',
  './agent-presence.spec.mjs',
  './ownership.spec.mjs',
  './bridge-contract.spec.mjs',
  './panel-style.spec.mjs',
  './cursor-lag.spec.mjs',
  './lease.spec.mjs',
  './sensitive.spec.mjs',
  './grant.spec.mjs',
  './panel.spec.mjs',
  './mcp.spec.mjs',
  './input-truth.spec.mjs',
  './element-model.spec.mjs',
  './guards.spec.mjs',
  './tool-fixes.spec.mjs',
  './auth-origin.spec.mjs',
];

for (const spec of SPECS) {
  await import(spec);
}
