// The extension's guard table and URL rule, checked against the tool surface and
// the daemon's copy of the rule.
import assert from 'node:assert/strict';
import test from 'node:test';

import { TOOLS } from '../../shared/mcp-tools.mjs';
import { privilegedUrlReason as daemonRule } from '../../daemon/policy.mjs';
import { GUARDS } from '../../extension/src/guards.js';
import { privilegedUrlReason as extensionRule } from '../../extension/src/urls.js';

test('every tool has guards, and nothing else does', () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(Object.keys(GUARDS).sort(), names);
});

test('every tool that is not a read is refused while paused; reads are not', () => {
  for (const tool of TOOLS) {
    const want = tool.group !== 'read';
    assert.equal(GUARDS[tool.name].pause, want, `${tool.name}: pause should be ${want}`);
  }
});

test('tools that change a tab, a group or a window check ownership', () => {
  for (const name of ['tabs_close', 'group_update', 'zoom', 'resize_window']) {
    assert.notEqual(GUARDS[name].ownership, 'none', name);
  }
});

test('the extension and the daemon refuse the same URLs', () => {
  const urls = [
    'chrome://settings', 'CHROME://flags', 'chrome-extension://abc/x.html', 'about:blank', 'devtools://x',
    'file:///etc/passwd', 'view-source:chrome://settings', 'https://chromewebstore.google.com/detail/x',
    'https://chrome.google.com/webstore/category', 'https://example.com/', 'http://127.0.0.1:8080/a', '',
  ];
  for (const url of urls) {
    assert.equal(Boolean(extensionRule(url)), Boolean(daemonRule(url)), url);
  }
});

test('no tool description promises a confirmation the default policy does not ask for', () => {
  for (const tool of TOOLS) {
    assert.doesNotMatch(tool.description, /always asks|asks for a separate confirmation/i, tool.name);
  }
});
