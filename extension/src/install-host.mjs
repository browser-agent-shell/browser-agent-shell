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

export const HOST_NAME = 'com.chrome_agent_shell';
export const HOST_DESCRIPTION = 'chrome-agent-shell daemon bridge (native messaging host)';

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

  let dirs;
  if (platform === 'darwin') dirs = MAC_APP_DIRS;
  else if (platform === 'linux') dirs = LINUX_CONFIG_DIRS;
  else throw new Error(`unsupported platform "${platform}"; only darwin and linux have documented paths`);

  const manifest = {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  };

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

function main(argv) {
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
