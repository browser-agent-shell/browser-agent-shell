// Minimal PNG decode, for assertions about pixels.
//
// A screenshot claim can only be checked against pixels. The alternative — reading
// back the overlay's own DOM state — proves what the extension set, not what the
// image contains, and those are exactly the two things that drifted apart when the
// overlay started showing up in screenshots.
//
// Scope is deliberately narrow: 8-bit, non-interlaced, colour type 2 (RGB) or 6
// (RGBA). That is what CDP's Page.captureScreenshot returns, and anything else
// throws instead of guessing.

import zlib from 'node:zlib';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function decodePng(base64) {
  const buf = Buffer.from(base64, 'base64');
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('interlaced PNG is not supported');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : null;
  if (!channels) throw new Error(`unsupported colour type ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);

  // Undo the per-scanline filters (PNG spec §9). Every filter is needed: skip one
  // and every later row is silently wrong, which would make a passing assertion
  // meaningless.
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    const cur = out.subarray(y * stride, (y + 1) * stride);

    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      switch (filter) {
        case 0: break;
        case 1: value += a; break;
        case 2: value += b; break;
        case 3: value += Math.floor((a + b) / 2); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: throw new Error(`bad PNG filter ${filter} on row ${y}`);
      }
      cur[x] = value & 0xff;
    }
  }

  return {
    width,
    height,
    /** @returns {{r:number,g:number,b:number,a:number}} */
    at(x, y) {
      const i = y * stride + x * channels;
      return {
        r: out[i],
        g: out[i + 1],
        b: out[i + 2],
        a: channels === 4 ? out[i + 3] : 255,
      };
    },
    /** Every distinct colour, with counts. Proves absence without guessing a tolerance. */
    histogram(step = 1) {
      const counts = new Map();
      for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
          const { r, g, b } = this.at(x, y);
          const key = `${r},${g},${b}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      return counts;
    },
  };
}

/** True when the colour is close to the overlay's whale blue (#0C5C8C) or its tint. */
export function looksLikeOverlay({ r, g, b }) {
  // The overlay is blue with almost no red. Anything that is clearly "blue-dominant,
  // dark-ish, low red" is either the border, the badge or the veil over a pale page.
  return b > r + 18 && b > 60 && r < 120;
}
