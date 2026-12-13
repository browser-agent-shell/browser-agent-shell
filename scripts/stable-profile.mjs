// Provision a Chrome profile with the unpacked extension already installed.
//
// Why this exists: Chrome 137+ ignores --load-extension from the command line
// (verified on Chrome 159.0.8154.58, 2026-12-12 — see
// docs/stable-verification.md). The documented fallback is to load unpacked by
// hand once and keep that profile; this script does the same thing
// deterministically so CI and local stable runs start from a known state.
//
// It writes the extension's entry into the profile's Preferences, using the
// fixed `key` from manifest.json so the extension ID never changes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function extensionIdFromManifest(manifest) {
  if (!manifest.key) throw new Error('manifest.json has no `key`; extension ID would be unstable');
  const der = Buffer.from(manifest.key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export function provisionProfile({ profileDir, extensionPath, version = '0.0.1' }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionPath, 'manifest.json'), 'utf8'));
  const id = extensionIdFromManifest(manifest);

  const defaultDir = path.join(profileDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefsPath = path.join(defaultDir, 'Preferences');
  const prefs = fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf8')) : {};

  prefs.extensions ??= {};
  prefs.extensions.settings ??= {};
  prefs.extensions.settings[id] = {
    active_permissions: { api: manifest.permissions, explicit_host: manifest.host_permissions },
    creation_flags: 38, // kDidAutoUpdate | kFromWebstore... value used by unpacked installs
    from_webstore: false,
    granted_permissions: { api: manifest.permissions, explicit_host: manifest.host_permissions },
    location: 4, // LOAD_UNPACKED
    manifest,
    path: extensionPath,
    state: 1, // ENABLED
    was_installed_by_default: false,
    was_installed_by_oem: false,
    withholding_permissions: false,
  };
  prefs.extensions.ui ??= {};
  prefs.extensions.ui.developer_mode = true;

  fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  return { id, prefsPath };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const root = path.resolve(here, '..');
  const profileDir =
    process.env.CAS_STABLE_PROFILE ||
    path.join(process.env.HOME, '.browser-agent-shell', 'stable-profile');
  const out = provisionProfile({ profileDir, extensionPath: path.join(root, 'extension') });
  console.log(JSON.stringify({ profileDir, ...out }, null, 2));
}
