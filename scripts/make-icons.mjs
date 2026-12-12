#!/usr/bin/env node
// Turn one source image into the four icon sizes the manifest needs, and produce a
// contact sheet so the result can be judged at the size that matters.
//
// Why a contact sheet: a generated icon usually looks fine at 1024 and turns into a
// smudge at 16. The sheet puts 16 / 32 / 48 / 128 side by side at 8× zoom, on both a
// light and a dark strip (the toolbar has both), so the failure is visible before it
// ships instead of after.
//
//   node scripts/make-icons.mjs <source.png>          # writes extension/media/*
//   node scripts/make-icons.mjs <source.png> --check   # only report, write nothing

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA = path.join(ROOT, 'extension/media');
const SIZES = [16, 32, 48, 128];

function requireTool(name) {
  try {
    execFileSync('command', ['-v', name], { shell: '/bin/sh', stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Trim a uniform border so a generated image with padding is not double-padded. */
function trim(source, target) {
  execFileSync('magick', [source, '-trim', '+repage', target]);
}

function square(source, size, target) {
  // Pad to a square first, then resize: resizing a non-square source squashes it.
  execFileSync('magick', [
    source,
    '-background',
    'none',
    '-gravity',
    'center',
    '-resize',
    `${size}x${size}`,
    '-extent',
    `${size}x${size}`,
    target,
  ]);
}

/** Pixel-level checks the eye cannot do reliably. */
function analyse(file) {
  // `%[opaque]` reports False when any pixel is not fully opaque, which is the
  // question that matters: the toolbar background shows through.
  const out = execFileSync(
    'magick',
    [file, '-format', '%[fx:mean.r] %[fx:mean.g] %[fx:mean.b] %[fx:standard_deviation] %[fx:mean.a] %[opaque]', 'info:'],
    { encoding: 'utf8' },
  ).trim().split(' ');
  const alpha = Number(out[4]);
  const opaque = out[5] === 'True' || out[5] === 'true';
  // Distinct colours after quantising to 16 levels per channel: a flat icon has few.
  const colours = Number(
    execFileSync('magick', [file, '-colors', '256', '-format', '%k', 'info:'], { encoding: 'utf8' }).trim(),
  );
  return {
    meanRGB: [Number(out[0]).toFixed(3), Number(out[1]).toFixed(3), Number(out[2]).toFixed(3)],
    stdDev: Number(out[3]).toFixed(3),
    alpha: alpha.toFixed(3),
    opaque,
    colours,
  };
}

function main() {
  const args = process.argv.slice(2);
  const source = args.find((a) => !a.startsWith('--'));
  const checkOnly = args.includes('--check');

  if (!source) {
    console.error('usage: node scripts/make-icons.mjs <source.png> [--check]');
    process.exit(2);
  }
  if (!fs.existsSync(source)) {
    console.error(`no such file: ${source}`);
    process.exit(2);
  }
  for (const tool of ['magick']) {
    if (!requireTool(tool)) {
      console.error(`${tool} is required (brew install imagemagick)`);
      process.exit(2);
    }
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'icon-'));
  const trimmed = path.join(work, 'trimmed.png');

  // SVG sources are rendered at 1024 with rsvg-convert first: magick's own SVG
  // reader goes through a delegate that is not always installed, and even when it
  // is, its hinting at small sizes is worse than rsvg's.
  let raster = source;
  if (source.toLowerCase().endsWith('.svg')) {
    if (!requireTool('rsvg-convert')) {
      console.error('rsvg-convert is required for SVG input (brew install librsvg)');
      process.exit(2);
    }
    raster = path.join(work, 'source-1024.png');
    execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', source, '-o', raster]);
  }
  trim(raster, trimmed);

  const report = { source, sizes: {}, checks: [] };
  fs.mkdirSync(MEDIA, { recursive: true });

  for (const size of SIZES) {
    // Always render into the work directory; copy to media only when shipping.
    // The contact sheet is built from these renders, so they must exist either way.
    const rendered = path.join(work, `icon${size}.png`);
    square(trimmed, size, rendered);
    if (!checkOnly) fs.copyFileSync(rendered, path.join(MEDIA, `icon${size}.png`));
    report.sizes[size] = {
      path: checkOnly ? '(not written)' : path.relative(ROOT, path.join(MEDIA, `icon${size}.png`)),
      bytes: fs.statSync(rendered).size,
    };
  }

  // Contact sheet: light strip on top, dark on the bottom, each at 8× so 16 px is
  // inspectable. Built from the real rendered sizes, not from an upscaled master.
  const tiles = (background) =>
    SIZES.map((size) => {
      const zoomed = path.join(work, `z${size}-${background}.png`);
      execFileSync('magick', [path.join(work, `icon${size}.png`), '-filter', 'point', '-resize', `${size * 8}x${size * 8}`, zoomed]);
      const padded = path.join(work, `p${size}-${background}.png`);
      execFileSync('magick', [zoomed, '-background', background, '-gravity', 'center', '-extent', `${128 * 8}x${128 * 8}`, padded]);
      return padded;
    });

  const lightTiles = tiles('#ffffff');
  const darkTiles = tiles('#2b2b2b');
  const lightRow = path.join(work, 'light.png');
  const darkRow = path.join(work, 'dark.png');
  execFileSync('magick', [...lightTiles, '+append', lightRow]);
  execFileSync('magick', [...darkTiles, '+append', darkRow]);
  const sheet = path.join(ROOT, 'docs/icon-review.png');
  execFileSync('magick', [lightRow, darkRow, '-append', sheet]);
  report.contactSheet = path.relative(ROOT, sheet);

  // Checks that are about fitness for a 16 px toolbar, not about taste.
  const stats16 = analyse(path.join(work, 'icon16.png'));
  const stats128 = analyse(path.join(work, 'icon128.png'));

  // Count visually distinct colour regions at 16 px: a smudge becomes one blob.
  const colours16 = Number(execFileSync('magick', [path.join(work, 'icon16.png'), '-colors', '32', '-format', '%k', 'info:'], { encoding: 'utf8' }).trim());

  if (colours16 < 3) {
    report.checks.push({
      level: 'fail',
      check: 'detail-at-16px',
      detail: `only ${colours16} distinct colours survive at 16 px — the mark collapses into a blob`,
    });
  } else if (colours16 < 5) {
    report.checks.push({
      level: 'warn',
      check: 'detail-at-16px',
      detail: `${colours16} distinct colours at 16 px — minimal but might be enough; look at the sheet`,
    });
  } else {
    report.checks.push({ level: 'ok', check: 'detail-at-16px', detail: `${colours16} distinct colours at 16 px` });
  }

  // Rounded corners are transparent by design, so a bare `opaque: false` is not a
  // defect. What would be a defect is an icon that is mostly transparent — one
  // that disappears on a light toolbar.
  const alpha16 = Number(stats16.alpha);
  if (alpha16 < 0.9) {
    report.checks.push({
      level: 'warn',
      check: 'transparency',
      detail: `only ${(alpha16 * 100).toFixed(1)}% of the 16 px icon is opaque; it may vanish on a light toolbar`,
    });
  } else {
    report.checks.push({ level: 'ok', check: 'transparency', detail: `${(alpha16 * 100).toFixed(1)}% opaque at 16 px` });
  }

  report.stats = { at16: stats16, at128: stats128 };
  console.log(JSON.stringify(report, null, 2));
}

main();
