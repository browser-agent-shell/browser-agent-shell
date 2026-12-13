// Native messaging host manifests for the daemon.
//
// Chrome, Chromium, Edge and Brave each look in their own NativeMessagingHosts
// directory and each manifest allows exactly one extension id - the id derived
// from the fixed `key` in extension/manifest.json, so it never changes between
// installs (scripts/stable-profile.mjs owns that derivation; this file imports it
// rather than copying it).
//
// Nothing here is installed by the tests: buildHostManifests() is pure data, and
// the CLI only writes files when run without --dry-run.
//
//   node extension/src/install-host.mjs --dry-run
//   node extension/src/install-host.mjs                       # writes manifests

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { extensionIdFromManifest } from '../../scripts/stable-profile.mjs';

export const HOST_NAME = 'com.browser_agent_shell';
export const HOST_DESCRIPTION = 'Browser Agent Shell daemon bridge (native messaging host)';

const MAC_APP_DIRS = {
  chrome: 'Google/Chrome',
  chromium: 'Chromium',
  edge: 'Microsoft Edge',
  brave: 'BraveSoftware/Brave-Browser',
};

const LINUX_CONFIG_DIRS = {
  chrome: '.config/google-chrome',
  chromium: '.config/chromium',
  edge: '.config/microsoft-edge',
  brave: '.config/BraveSoftware/Brave-Browser',
};

/**
 * Windows registry keys, one per browser.
 *
 * Windows has no NativeMessagingHosts folder. Each browser reads a registry value
 * whose *name* is the host name and whose *data* is the absolute path to a JSON
 * manifest. Current-user keys, because installing for every user would need an
 * elevation prompt for something that only affects the person running it.
 */
const WIN_REGISTRY_KEYS = {
  chrome: 'HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts',
  chromium: 'HKEY_CURRENT_USER\\Software\\Chromium\\NativeMessagingHosts',
  edge: 'HKEY_CURRENT_USER\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  brave: 'HKEY_CURRENT_USER\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
};

/** The JSON Chrome reads for a host on macOS and Linux. */
function buildManifest({ hostPath, id }) {
  return {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  };
}

/**
 * What Windows needs, as data rather than as registry writes.
 *
 * Two things go into the registry per browser: a key that does not exist by default,
 * and a value whose name is the host name and whose data is the absolute path of a
 * JSON manifest. The manifest itself is an ordinary file, written wherever the caller
 * chooses; only its location is recorded in the registry.
 *
 * Returning data rather than writing means this can be asserted on any platform. The
 * writing lives in scripts/install-windows.ps1, which is the only place that can run
 * `reg add`, and is the only part of this that has never been executed on Windows.
 *
 * @returns {{browser: string, key: string, valueName: string, data: string}[]}
 */
export function buildWindowsRegistrations({ extensionPath, manifestPath, extensionId } = {}) {
  const id = extensionId ?? resolveExtensionId(extensionPath);
  if (!/^[a-p]{32}$/.test(id)) {
    throw new Error(`extension id must be 32 characters a-p, got "${id}"`);
  }
  if (typeof manifestPath !== 'string' || !/^[A-Za-z]:\\|^\\\\/.test(manifestPath)) {
    // Chrome resolves this path itself, from the registry, with no working directory
    // to help it. A relative path would register cleanly and fail at launch.
    throw new Error(`manifestPath must be an absolute Windows path, got "${manifestPath}"`);
  }
  return Object.entries(WIN_REGISTRY_KEYS).map(([browser, key]) => ({
    browser,
    key,
    valueName: HOST_NAME,
    data: manifestPath,
  }));
}

/** The extension id this checkout always has, from manifest.json's `key`. */
export function resolveExtensionId(extensionPath) {
  const manifestPath = path.join(extensionPath, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return extensionIdFromManifest(manifest);
}

/**
 * Build the manifests as { absolutePath → manifestObject }. Pure: no writes.
 *
 * @param {object} options
 * @param {string} options.extensionPath  path to the extension directory
 * @param {string} options.hostPath       absolute path to the host executable/script
 * @param {string} [options.extensionId]  defaults to the id from manifest.json
 * @param {string} [options.platform]     'darwin' | 'linux' (default process.platform)
 * @param {string} [options.home]         home directory override (tests)
 */
export function buildHostManifests({
  extensionPath,
  hostPath,
  extensionId,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const id = extensionId ?? resolveExtensionId(extensionPath);
  if (!/^[a-p]{32}$/.test(id)) {
    throw new Error(`extension id must be 32 characters a–p, got "${id}"`);
  }
  if (typeof hostPath !== 'string' || hostPath.length === 0) {
    throw new Error('hostPath is required');
  }
  if (!path.isAbsolute(hostPath)) {
    // Chrome ignores relative host paths, so this would install a broken host.
    throw new Error(`hostPath must be absolute, got "${hostPath}"`);
  }

  // Windows does not use this shape at all: it stores the path to the manifest in
  // the registry instead of looking in a folder. See buildWindowsRegistrations.
  let dirs;
  if (platform === 'darwin') dirs = MAC_APP_DIRS;
  else if (platform === 'linux') dirs = LINUX_CONFIG_DIRS;
  else throw new Error(
    `unsupported platform "${platform}" here; Windows registers the host in the registry, ` +
      'so use buildWindowsRegistrations() on that platform',
  );

  const manifest = buildManifest({ hostPath, id });

  const manifests = {};
  for (const relative of Object.values(dirs)) {
    const base =
      platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', relative)
        : path.join(home, relative);
    manifests[path.join(base, 'NativeMessagingHosts', `${HOST_NAME}.json`)] = { ...manifest };
  }
  return manifests;
}

function parseArgs(argv) {
  const options = { dryRun: false };
  for (const arg of argv) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--uninstall') options.uninstall = true;
    else if (arg.startsWith('--platform=')) options.platform = arg.slice('--platform='.length);
    else if (arg.startsWith('--home=')) options.home = arg.slice('--home='.length);
    else if (arg.startsWith('--host=')) options.host = arg.slice('--host='.length);
    else if (arg.startsWith('--extension=')) options.extension = arg.slice('--extension='.length);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument "${arg}"`);
  }
  return options;
}

/**
 * `--print-windows-plan=<json>`: emit what Windows should write, as JSON on stdout.
 *
 * The PowerShell installer cannot import this file, so it asks for the data. One
 * implementation of the registry keys and the manifest shape, two front ends: the
 * shell script for macOS and Linux, and the PowerShell script for Windows. A second
 * copy of the key names in PowerShell is a second place to be wrong.
 */
function printWindowsPlan(argv) {
  const arg = argv.find((a) => a.startsWith('--print-windows-plan='));
  if (!arg) return false;
  const options = JSON.parse(arg.slice('--print-windows-plan='.length));
  const plan = {
    manifest: buildManifest({ hostPath: options.hostPath, id: resolveExtensionId(options.extensionPath) }),
    registrations: buildWindowsRegistrations(options),
  };
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  return true;
}

function main(argv) {
  if (printWindowsPlan(argv)) return;
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(
      `Usage: node extension/src/install-host.mjs [--dry-run] [--uninstall] [--platform=darwin|linux]\n` +
        `       [--home=<dir>] [--host=<absolute path>] [--extension=<dir>]\n`,
    );
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const extensionPath = options.extension ?? path.join(root, 'extension');
  const hostPath = options.host ?? path.join(root, 'daemon', 'native-host.mjs');
  const platform = options.platform ?? process.platform;
  const manifests = buildHostManifests({
    extensionPath,
    hostPath,
    platform,
    home: options.home ?? os.homedir(),
  });

  if (options.dryRun) {
    process.stdout.write(
      `${JSON.stringify({ dryRun: true, hostName: HOST_NAME, hostPath, manifests }, null, 2)}\n`,
    );
    return;
  }

  if (options.uninstall) {
    // Removing is the same list of paths, so it lives here rather than being
    // reimplemented in every installer that calls this file.
    let removed = 0;
    for (const file of Object.keys(manifests)) {
      if (!fs.existsSync(file)) continue;
      fs.rmSync(file);
      process.stdout.write(`removed ${file}\n`);
      removed += 1;
    }
    if (!removed) process.stdout.write('nothing to remove\n');
    return;
  }

  for (const [file, manifest] of Object.entries(manifests)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`wrote ${file}\n`);
  }
  process.stdout.write(
    `\nDone. The host at ${hostPath} must exist and be executable before Chrome can launch it.\n`,
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`install-host: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
