// Manifest contract: the extension's declared surface is the product's safety
// boundary, so it is asserted in a unit test rather than trusted by reading.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));

test('manifest is MV3 with the documented permissions', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  for (const p of [
    'debugger',
    'tabs',
    'tabGroups',
    'sidePanel',
    'scripting',
    'activeTab',
    'storage',
    'alarms',
    'webNavigation',
    'nativeMessaging',
  ]) {
    assert.ok(manifest.permissions.includes(p), `missing permission ${p}`);
  }
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.ok(manifest.minimum_chrome_version >= '136');
});

test('no extension page is reachable as a web resource except the overlay stylesheet', () => {
  const resources = manifest.web_accessible_resources.flatMap((r) => r.resources);
  assert.deepEqual(resources, ['src/overlay.css']);
});

test('every file named by the manifest exists', () => {
  const named = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    ...manifest.web_accessible_resources.flatMap((r) => r.resources),
  ];
  for (const rel of named) {
    assert.ok(fs.existsSync(path.join(ROOT, 'extension', rel)), `missing extension/${rel}`);
  }
});

test('icons: four sizes exist, are PNG, and are the size they claim', () => {
  // A toolbar icon is drawn at 16 px. If only a 128 is declared, Chrome scales it
  // down itself and the result is whatever its scaler does — which measured as a
  // grey smudge. Declaring each size means the file that ships is the file that
  // was reviewed at that size (docs/icon-review.png).
  const icons = manifest.icons ?? {};
  for (const size of ['16', '32', '48', '128']) {
    assert.ok(icons[size], `manifest must declare a ${size}px icon`);
    const file = path.join(ROOT, 'extension', icons[size]);
    assert.ok(fs.existsSync(file), `missing ${icons[size]}`);
    const buf = fs.readFileSync(file);
    assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG', `${icons[size]} is not a PNG`);
    assert.equal(buf.readUInt32BE(16), Number(size), `${icons[size]} width`);
    assert.equal(buf.readUInt32BE(20), Number(size), `${icons[size]} height`);
  }
  assert.deepEqual(manifest.action.default_icon, icons, 'the toolbar icon uses the same set');
});
