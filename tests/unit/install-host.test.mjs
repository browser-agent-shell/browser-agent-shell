// Native messaging host manifests: paths, the single allowed extension origin,
// and the extension id derived from the fixed `key`. Pure data only - the tests
// never install anything.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { HOST_NAME, buildHostManifests, resolveExtensionId } from '../../extension/src/install-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXTENSION = path.join(ROOT, 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'manifest.json'), 'utf8'));

/** The documented derivation, written out independently of the implementation. */
function expectedExtensionId() {
  const der = Buffer.from(manifest.key, 'base64');
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map((nibble) => String.fromCharCode(97 + parseInt(nibble, 16))).join('');
}

test('extension id comes from the manifest key, so it never changes', () => {
  const id = resolveExtensionId(EXTENSION);
  assert.equal(id, expectedExtensionId());
  assert.match(id, /^[a-p]{32}$/);
});

test('manifests exist for Chrome, Chromium, Edge and Brave on macOS', () => {
  const home = '/Users/tester';
  const hostPath = '/opt/chrome-agent-shell/native-host.mjs';
  const manifests = buildHostManifests({ extensionPath: EXTENSION, hostPath, platform: 'darwin', home });

  const files = Object.keys(manifests);
  assert.equal(files.length, 4);
  for (const file of files) {
    assert.ok(file.startsWith(path.join(home, 'Library', 'Application Support')), file);
    assert.ok(file.endsWith(path.join('NativeMessagingHosts', `${HOST_NAME}.json`)), file);
    const entry = manifests[file];
    assert.deepEqual(Object.keys(entry).sort(), ['allowed_origins', 'description', 'name', 'path', 'type']);
    assert.equal(entry.name, HOST_NAME);
    assert.equal(entry.type, 'stdio');
    assert.equal(entry.path, hostPath);
    assert.deepEqual(entry.allowed_origins, [`chrome-extension://${expectedExtensionId()}/`]);
    assert.equal(entry.allowed_origins.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(entry)), entry);
  }
  for (const browser of ['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser']) {
    assert.ok(files.some((file) => file.includes(path.join('Application Support', browser))), browser);
  }
});

test('manifests exist for the four Linux browsers', () => {
  const home = '/home/tester';
  const manifests = buildHostManifests({
    extensionPath: EXTENSION,
    hostPath: '/usr/local/lib/chrome-agent-shell/native-host.mjs',
    platform: 'linux',
    home,
  });
  const files = Object.keys(manifests);
  assert.equal(files.length, 4);
  for (const config of ['google-chrome', 'chromium', 'microsoft-edge', 'BraveSoftware/Brave-Browser']) {
    assert.ok(
      files.some((file) => file === path.join(home, '.config', config, 'NativeMessagingHosts', `${HOST_NAME}.json`)),
      config,
    );
  }
});

test('an explicit extensionId is used verbatim, and bad input fails loudly', () => {
  const id = expectedExtensionId();
  const manifests = buildHostManifests({
    extensionPath: EXTENSION,
    hostPath: '/opt/host',
    extensionId: id,
    platform: 'linux',
    home: '/home/tester',
  });
  for (const entry of Object.values(manifests)) {
    assert.deepEqual(entry.allowed_origins, [`chrome-extension://${id}/`]);
  }

  assert.throws(
    () => buildHostManifests({ extensionPath: EXTENSION, hostPath: 'relative/host', platform: 'linux' }),
    /must be absolute/,
  );
  assert.throws(
    () => buildHostManifests({ extensionPath: EXTENSION, hostPath: '/opt/host', extensionId: 'not-an-id', platform: 'linux' }),
    /a–p|a-p/,
  );
  assert.throws(
    () => buildHostManifests({ extensionPath: EXTENSION, hostPath: '/opt/host', platform: 'win32' }),
    /unsupported platform/,
  );
});

test('the CLI --dry-run prints manifests and writes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-host-dry-'));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(EXTENSION, 'src', 'install-host.mjs'), '--dry-run', '--platform=linux', `--home=${home}`],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const printed = JSON.parse(result.stdout);
    assert.equal(printed.dryRun, true);
    assert.equal(printed.hostName, HOST_NAME);
    assert.equal(Object.keys(printed.manifests).length, 4);
    assert.deepEqual(fs.readdirSync(home), [], 'dry run must not create NativeMessagingHosts directories');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
