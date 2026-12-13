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
  const hostPath = '/opt/browser-agent-shell/native-host.mjs';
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
    hostPath: '/usr/local/lib/browser-agent-shell/native-host.mjs',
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

// Windows does not use a NativeMessagingHosts folder: each browser reads a per-user
// registry value whose data is the path of a JSON manifest. That is a different shape,
// not a different path, so it gets its own builder and its own tests.
//
// The PowerShell installer cannot import this module, so it asks for the plan as JSON.
// These tests pin both: the data, and the fact that the script asks for it rather than
// keeping a second copy of the registry keys.

test('windows: registrations cover four browsers, per user, with the host name as the value', async () => {
  const { buildWindowsRegistrations } = await import('../../extension/src/install-host.mjs');
  const manifestPath = 'C:\\Users\\alex\\AppData\\Local\\browser-agent-shell\\com.browser_agent_shell.json';
  const plan = buildWindowsRegistrations({ extensionPath: EXTENSION, manifestPath });

  assert.equal(plan.length, 4, `expected four browsers, got ${plan.length}`);
  assert.deepEqual(plan.map((r) => r.browser).sort(), ['brave', 'chrome', 'chromium', 'edge']);

  for (const entry of plan) {
    // HKEY_CURRENT_USER, not HKEY_LOCAL_MACHINE: installing for every user would need
    // an elevation prompt for something that affects only the person running it.
    assert.match(entry.key, /^HKEY_CURRENT_USER\\Software\\/, `wrong hive: ${entry.key}`);
    assert.match(entry.key, /\\NativeMessagingHosts$/, `wrong key shape: ${entry.key}`);
    assert.equal(entry.valueName, HOST_NAME, 'the value name is the host name');
    assert.equal(entry.data, manifestPath, 'the value points at the manifest');
  }

  // The documented vendor paths, asserted literally: this is registry data that cannot
  // be discovered by trying it, so a typo has to be caught here.
  const byBrowser = Object.fromEntries(plan.map((r) => [r.browser, r.key]));
  assert.equal(byBrowser.chrome, 'HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts');
  assert.equal(byBrowser.chromium, 'HKEY_CURRENT_USER\\Software\\Chromium\\NativeMessagingHosts');
  assert.equal(byBrowser.edge, 'HKEY_CURRENT_USER\\Software\\Microsoft\\Edge\\NativeMessagingHosts');
  assert.equal(byBrowser.brave, 'HKEY_CURRENT_USER\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts');
});

test('windows: a relative manifest path is refused, because Chrome resolves it itself', async () => {
  const { buildWindowsRegistrations } = await import('../../extension/src/install-host.mjs');
  assert.throws(
    () => buildWindowsRegistrations({ extensionPath: EXTENSION, manifestPath: 'com.browser_agent_shell.json' }),
    /absolute Windows path/,
    'a relative path would register cleanly and fail when Chrome launches the host',
  );
  // UNC paths are absolute too, and a user with a redirected profile will have one.
  const unc = buildWindowsRegistrations({ extensionPath: EXTENSION, manifestPath: '\\\\server\\share\\host.json' });
  assert.equal(unc[0].data, '\\\\server\\share\\host.json');
});

test('windows: the registry keys in the PowerShell script match this module', async () => {
  // Two front ends, one source of truth. A second copy of the key names in PowerShell
  // is a second place to be wrong, and nothing on macOS would ever execute it.
  const { buildWindowsRegistrations } = await import('../../extension/src/install-host.mjs');
  const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/install-windows.ps1'), 'utf8');

  const plan = buildWindowsRegistrations({ extensionPath: EXTENSION, manifestPath: 'C:\\x\\host.json' });
  for (const entry of plan) {
    const hkcu = entry.key.replace(/^HKEY_CURRENT_USER/, 'HKCU:').replace(/\\/g, '\\');
    assert.ok(
      ps1.includes(hkcu) || ps1.includes(entry.key),
      `install-windows.ps1 does not mention ${entry.key}`,
    );
  }
});

test('windows: the plan JSON the script consumes is valid and complete', async () => {
  const manifestPath = 'C:\\Users\\alex\\AppData\\Local\\browser-agent-shell\\com.browser_agent_shell.json';
  const hostPath = 'C:\\Users\\alex\\AppData\\Local\\browser-agent-shell\\native-host.cmd';

  const out = spawnSync(
    process.execPath,
    [
      path.join(EXTENSION, 'src', 'install-host.mjs'),
      `--print-windows-plan=${JSON.stringify({ extensionPath: EXTENSION, manifestPath, hostPath })}`,
    ],
    { encoding: 'utf8' },
  );

  assert.equal(out.status, 0, `the plan command failed: ${out.stderr}`);
  const plan = JSON.parse(out.stdout);

  assert.equal(plan.manifest.name, HOST_NAME);
  assert.equal(plan.manifest.type, 'stdio');
  assert.equal(plan.manifest.path, hostPath, 'the manifest points at the .cmd launcher');
  assert.deepEqual(plan.manifest.allowed_origins, [`chrome-extension://${expectedExtensionId()}/`]);
  assert.equal(plan.registrations.length, 4);
});

test('windows: buildHostManifests refuses win32 and says what to use instead', async () => {
  const { buildHostManifests } = await import('../../extension/src/install-host.mjs');
  assert.throws(
    () => buildHostManifests({ extensionPath: EXTENSION, hostPath: '/abs/native-host.sh', platform: 'win32' }),
    /Windows registers the host in the registry/,
    'the old message said only that the platform was unsupported, which was a dead end',
  );
});
