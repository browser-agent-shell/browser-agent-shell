// The upload deny list is a security floor, so it gets its own unit test.
//
// Why it lives in files.js and not in sw.js: two copies of a deny list are two lists
// that drift, and the one that drifts is the one that stops blocking ~/.ssh. This test
// walks every entry so that a future edit cannot quietly make one of them decorative.

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertUploadable, uploadRefusal } from '../../extension/src/files.js';

const home = os.homedir();

test('every credential location in the deny list is actually refused', () => {
  const mustBlock = [
    path.join(home, '.browser-agent-shell', 'secret'),
    path.join(home, '.browser-agent-shell', 'audit.jsonl'),
    // An install from before the rename keeps its secret here.
    path.join(home, '.chrome-agent-shell', 'secret'),
    path.join(home, '.ssh', 'id_rsa'),
    path.join(home, '.ssh', 'config'),
    path.join(home, '.aws', 'credentials'),
    path.join(home, '.gnupg', 'private-keys-v1.d', 'x.key'),
    path.join(home, '.kube', 'config'),
    path.join(home, '.docker', 'config.json'),
    path.join(home, '.config', 'gcloud', 'credentials.db'),
    path.join(home, 'Library', 'Keychains', 'login.keychain-db'),
    path.join(home, '.netrc'),
    path.join(home, '.git-credentials'),
    path.join(home, 'project', '.env'),
    path.join(home, 'project', '.env.local'),
    '/tmp/somewhere/id_ed25519',
    path.join(home, '.npmrc'),
    path.join(home, '.pypirc'),
    path.join(home, '.config', 'gh', 'hosts.yml'),
    path.join(home, 'project', '.envrc'),
    path.join(home, '.password-store', 'bank.gpg'),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Cookies'),
    path.join(home, '.config', 'google-chrome', 'Default', 'Login Data'),
    '/srv/tls/server.pem',
    '/tmp/deploy/client.key',
    '/tmp/cert.p12',
  ];
  for (const filePath of mustBlock) {
    assert.ok(uploadRefusal(filePath), `should refuse ${filePath}`);
    assert.throws(() => assertUploadable([filePath]), /Refusing/, filePath);
  }
});

test('ordinary files pass, so the floor is not a wall', () => {
  const fine = [
    path.join(home, 'Desktop', 'photo.png'),
    path.join(home, 'Documents', 'report.pdf'),
    '/tmp/upload.csv',
  ];
  for (const filePath of fine) {
    assert.equal(uploadRefusal(filePath), null, `should allow ${filePath}`);
    assert.deepEqual(assertUploadable([filePath]), [filePath]);
  }
});

test('the reason is named, not just the refusal', () => {
  assert.equal(uploadRefusal(path.join(home, '.ssh', 'id_rsa')).code, 'credential-store');
  assert.equal(uploadRefusal('/srv/app/.env').code, 'env-file');
  // A private key outside any known directory is still a private key.
  assert.equal(uploadRefusal('/tmp/deploy/id_ed25519').code, 'private-key');
});

test('relative paths and non-strings are refused before any lookup', () => {
  assert.throws(() => assertUploadable(['relative/path.png']), /absolute/i);
  assert.throws(() => assertUploadable([42]), /absolute/i);
  assert.throws(() => assertUploadable([]), /non-empty/i);
  assert.throws(() => assertUploadable('not-an-array'), /non-empty/i);
});

test('the cap is ten files', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => `/tmp/f${i}.txt`);
  assert.throws(() => assertUploadable(eleven), /10 files/i);
  assert.equal(assertUploadable(eleven.slice(0, 10)).length, 10);
});

test('a Windows path is checked by the same rules', () => {
  // Backslashes are normalised, so the secret is caught on Windows too.
  assert.ok(uploadRefusal('C:\\Users\\dev\\.browser-agent-shell\\secret'));
  assert.equal(uploadRefusal('C:\\Users\\dev\\Pictures\\shot.png'), null);
});

test('the daemon follows a symlink, so a link to a key is judged as the key', async () => {
  const fs = await import('node:fs/promises');
  const { resolveUploadPaths } = await import('../../daemon/file-paths.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cas-link-'));
  const fakeSsh = path.join(dir, '.ssh');
  await fs.mkdir(fakeSsh);
  await fs.writeFile(path.join(fakeSsh, 'id_rsa'), 'not a real key');
  const link = path.join(dir, 'notes.txt');
  await fs.symlink(path.join(fakeSsh, 'id_rsa'), link);
  try {
    assert.equal(uploadRefusal(link), null, 'the link name alone looks harmless');
    const real = await resolveUploadPaths('page_upload', { paths: [link] });
    assert.equal(real.ok, true);
    assert.ok(uploadRefusal(real.args.paths[0]), `the resolved path is refused: ${real.args.paths[0]}`);
    const missing = await resolveUploadPaths('page_upload', { paths: [path.join(dir, 'nope')] });
    assert.equal(missing.ok, false);
    const other = await resolveUploadPaths('page_click', { paths: [link] });
    assert.equal(other.args.paths[0], link, 'other tools are left alone');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
