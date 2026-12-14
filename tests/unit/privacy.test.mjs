// The privacy page in the extension is generated from docs/privacy-policy.md and must
// not drift from it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { SOURCE, TARGET, renderPrivacyPage } from '../../scripts/build-privacy.mjs';

test('extension/src/privacy.html matches docs/privacy-policy.md (run scripts/build-privacy.mjs)', () => {
  const expected = renderPrivacyPage(fs.readFileSync(SOURCE, 'utf8'));
  assert.equal(fs.readFileSync(TARGET, 'utf8'), expected);
});

test('the panel links to the privacy page, and the page names the legal representative', () => {
  const panel = fs.readFileSync(new URL('../../extension/src/panel.html', import.meta.url), 'utf8');
  assert.match(panel, /href="privacy\.html"/);
  const page = fs.readFileSync(TARGET, 'utf8');
  assert.match(page, /Võ Văn Vũ/);
  assert.match(page, /does not decide anything on its own/);
});
