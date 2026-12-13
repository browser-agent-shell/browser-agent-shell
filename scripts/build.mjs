// Build a distributable zip of the extension, and verify the manifest first.
//
// What ships: extension/ only. Tests, plans, docs and the daemon do NOT belong in
// the extension bundle — a Web Store reviewer should be able to read every line in
// the zip, and an unpacked install should not carry a test harness into the
// browser.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
}

/** Every file the manifest points at must exist, or the install fails silently. */
export function verifyManifest() {
  const manifest = readManifest();
  const problems = [];
  const named = [
    manifest.background?.service_worker,
    manifest.side_panel?.default_path,
    ...(manifest.content_scripts ?? []).flatMap((cs) => cs.js ?? []),
    ...(manifest.web_accessible_resources ?? []).flatMap((r) => r.resources ?? []),
  ].filter(Boolean);

  for (const rel of named) {
    if (!fs.existsSync(path.join(EXT, rel))) problems.push(`missing file: extension/${rel}`);
  }
  if (manifest.manifest_version !== 3) problems.push('manifest_version must be 3');
  if (!manifest.version || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    problems.push(`version "${manifest.version}" is not x.y.z`);
  }
  if (!manifest.key) problems.push('manifest.key is missing: the extension id would change on every install');
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('debugger')) {
    problems.push('the debugger permission is required');
  }
  return { manifest, problems, named };
}

/**
 * Files that must never be inside the built zip.
 *
 * `src/install-host.mjs` is included here on purpose: it is a Node CLI that writes
 * native-messaging host manifests on the developer's machine. It imports `node:`
 * modules and can never run inside a browser, so shipping it would only be a file
 * a reviewer has to ask about.
 */
const FORBIDDEN = [
  /(^|\/)tests\//,
  /(^|\/)plans\//,
  /(^|\/)docs\//,
  /(^|\/)daemon\//,
  /node_modules\//,
  /\.DS_Store$/,
  /^src\/install-host\.mjs$/,
];

export function collectFiles(dir = EXT, base = EXT, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (FORBIDDEN.some((re) => re.test(rel)) || FORBIDDEN.some((re) => re.test(entry.name))) continue;
    if (entry.isDirectory()) collectFiles(full, base, out);
    else out.push(rel);
  }
  return out.sort();
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function build() {
  const { manifest, problems } = verifyManifest();
  if (problems.length) {
    console.error('manifest check failed:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }

  fs.mkdirSync(DIST, { recursive: true });
  const files = collectFiles();
  const name = `browser-agent-shell-${manifest.version}.zip`;
  const outPath = path.join(DIST, name);
  fs.rmSync(outPath, { force: true });

  // `zip -X` keeps extended attributes out; `-r .` from inside extension/ keeps
  // the archive paths relative to the extension root, which is what Chrome wants.
  execFileSync('zip', ['-q', '-X', '-r', outPath, '.', '-x', '*.DS_Store'], { cwd: EXT });

  const digest = sha256(outPath);
  const report = {
    name,
    path: path.relative(ROOT, outPath),
    bytes: fs.statSync(outPath).size,
    sha256: digest,
    version: manifest.version,
    files,
  };
  fs.writeFileSync(path.join(DIST, 'build.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(
    path.join(DIST, `${name}.sha256`),
    `${digest}  ${name}\n`,
  );

  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) build();
