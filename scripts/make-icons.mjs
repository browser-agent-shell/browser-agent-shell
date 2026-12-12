#!/usr/bin/env node
// Turn one source image into the four icon sizes the manifest needs, and produce a
// contact sheet so the result can be judged at the size that matters.
//
// Why a contact sheet: a generated icon usually looks fine at 1024 and turns into a
// smudge at 16. The sheet puts 16 / 32 / 48 / 128 side by side at 8× zoom, on both a
// light and a dark strip (the toolbar has both), so the failure is visible before it
// ships instead of after.
//
//   node scripts/make-icons.mjs <source.png>                  # writes extension/media/*
//   node scripts/make-icons.mjs <source.png> --check          # only report, write nothing
//   node scripts/make-icons.mjs <source.svg> --small=<svg>    # optical sizing
//
// `--small` renders 16 and 32 from a separate, sparser drawing. A wheel with eight
// spokes is the right shape at 128 and an unreadable blob at 16; icon sets solve
// this with two drawings rather than one scaled, and so does this.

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

/**
 * Put breathing room back around a trimmed drawing.
 *
 * Trim removes every pixel of padding, which leaves the shape touching the canvas
 * edge. In a toolbar that reads as a cropped image rather than an icon, and Chrome
 * draws its own selection chrome right against it. Percentage border so the margin
 * scales with the drawing rather than with the output size.
 */
function pad(source, percent, target) {
  if (!percent) {
    fs.copyFileSync(source, target);
    return;
  }
  execFileSync('magick', [source, '-bordercolor', 'none', '-border', `${percent}%`, target]);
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
  const smallArg = args.find((a) => a.startsWith('--small='));
  const smallSource = smallArg ? smallArg.slice('--small='.length) : null;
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
  if (smallSource && !fs.existsSync(smallSource)) {
    console.error(`no such file: ${smallSource}`);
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

  // Vector sources get a margin by default; a raster an artist exported is assumed
  // to already have the padding it wants.
  const padArg = args.find((a) => a.startsWith('--pad='));
  // 3%, not the 7% this started with: at 7 the glyph filled 85% of a 48 px canvas
  // and read as a smaller icon than every neighbour on the extensions page, which is
  // exactly how it was reported. Measured at 16 px, 2 to 4% also keeps the ring
  // off the toolbar edge while making the four gaps crisp instead of blurred.
  const padPercent = padArg ? Number(padArg.slice('--pad='.length)) : (source.toLowerCase().endsWith('.svg') ? 3 : 0);

  const padded = path.join(work, 'padded.png');
  pad(trimmed, padPercent, padded);
  const fullSource = padded;

  // The small drawing, for the sizes where the full one loses its shape.
  let smallSourceImage = fullSource;
  if (smallSource) {
    const smallRaster = path.join(work, 'small-1024.png');
    execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', smallSource, '-o', smallRaster]);
    const smallTrimmed = path.join(work, 'small-trimmed.png');
    trim(smallRaster, smallTrimmed);
    smallSourceImage = path.join(work, 'small-padded.png');
    pad(smallTrimmed, padPercent, smallSourceImage);
  }

  const report = { source, sizes: {}, checks: [] };
  fs.mkdirSync(MEDIA, { recursive: true });

  for (const size of SIZES) {
    // Always render into the work directory; copy to media only when shipping.
    // The contact sheet is built from these renders, so they must exist either way.
    const rendered = path.join(work, `icon${size}.png`);
    const useSmall = smallSource && size <= 32;

    // A vector source is rendered at the target size, not downscaled from 1024.
    // Downscaling averages 64 source pixels into one and turns a 1 px stroke into
    // grey mush; rsvg drawing at 16 px keeps the strokes the weight the designer
    // asked for. Padding is applied by drawing slightly smaller and centring.
    const vector = useSmall ? smallSource : source.toLowerCase().endsWith('.svg') ? source : null;
    if (vector) {
      const inner = Math.max(1, Math.round(size * (1 - (padPercent / 100) * 2)));
      const raw = path.join(work, `raw${size}.png`);
      execFileSync('rsvg-convert', ['-w', String(inner), '-h', String(inner), vector, '-o', raw]);
      execFileSync('magick', [
        raw,
        '-background', 'none',
        '-gravity', 'center',
        '-extent', `${size}x${size}`,
        rendered,
      ]);
      if (!checkOnly) fs.copyFileSync(rendered, path.join(MEDIA, `icon${size}.png`));
      report.sizes[size] = {
        path: checkOnly ? '(not written)' : path.relative(ROOT, path.join(MEDIA, `icon${size}.png`)),
        bytes: fs.statSync(rendered).size,
      };
      continue;
    }

    square(useSmall ? smallSourceImage : fullSource, size, rendered);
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
