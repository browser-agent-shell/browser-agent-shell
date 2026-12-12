import fs from 'node:fs';

// ── helpers ────────────────────────────────────────────────────────────────
const round = (n) => +n.toFixed(1);

const arc = (cx, cy, rx, ry, a0, a1, n = 90) => {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + (a1 - a0) * (i / n);
    pts.push([round(cx + rx * Math.cos(a)), round(cy + ry * Math.sin(a))]);
  }
  return pts;
};

const bez = (p0, c1, c2, p1, n = 60) => {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    pts.push([
      round(u*u*u*p0[0] + 3*u*u*t*c1[0] + 3*u*t*t*c2[0] + t*t*t*p1[0]),
      round(u*u*u*p0[1] + 3*u*u*t*c1[1] + 3*u*t*t*c2[1] + t*t*t*p1[1]),
    ]);
  }
  return pts;
};

const line = (x1, y1, x2, y2, n = 20) =>
  Array.from({ length: n + 1 }, (_, i) => [round(x1 + (x2 - x1) * i / n), round(y1 + (y2 - y1) * i / n)]);

const poly = (p, close = false) => {
  const out = p.flatMap(([x, y]) => ({ x, y }));
  if (close) out.push({ x: p[0][0], y: p[0][1] });
  return out.map(({ x, y }) => [x, y]);
};

// ── geometry: a sitting cat facing the viewer ──────────────────────────────
const CX = 600;          // axis of symmetry
const HEAD = { x: CX, y: 250, r: 96 };

const ptsOnHead = (deg) => {
  const a = deg * Math.PI / 180;
  return [round(HEAD.x + HEAD.r * Math.cos(a)), round(HEAD.y + HEAD.r * Math.sin(a))];
};

const strokes = [];

// head — full circle, starting at the bottom so the stroke closes cleanly
strokes.push({ name: 'head', pts: arc(HEAD.x, HEAD.y, HEAD.r, HEAD.r, Math.PI / 2, Math.PI * 2.5, 130) });

// ears — base points sit on the circle so they visually attach
const earL = [ptsOnHead(200), [470, 92], ptsOnHead(253)];
const earR = [ptsOnHead(287), [730, 92], ptsOnHead(340)];
strokes.push({ name: 'ear-left',  pts: poly(earL) });
strokes.push({ name: 'ear-right', pts: poly(earR) });

// inner ears
strokes.push({ name: 'inner-left',  pts: poly([ptsOnHead(208), [487, 122], ptsOnHead(245)]) });
strokes.push({ name: 'inner-right', pts: poly([ptsOnHead(295), [713, 122], ptsOnHead(332)]) });

// eyes: outline + pupil
for (const dx of [-34, 34]) {
  strokes.push({ name: `eye-${dx < 0 ? 'l' : 'r'}`,   pts: arc(CX + dx, 238, 15, 17, 0, Math.PI * 2, 40) });
  strokes.push({ name: `pupil-${dx < 0 ? 'l' : 'r'}`, pts: arc(CX + dx + 1, 240, 5, 7, 0, Math.PI * 2, 22) });
}

// nose — small triangle, closed
strokes.push({ name: 'nose', pts: poly([[CX - 13, 282], [CX + 13, 282], [CX, 297]], true) });

// mouth — two curves hanging off the nose
strokes.push({ name: 'mouth-l', pts: bez([CX, 297], [CX, 312], [CX - 16, 320], [CX - 28, 309], 26) });
strokes.push({ name: 'mouth-r', pts: bez([CX, 297], [CX, 312], [CX + 16, 320], [CX + 28, 309], 26) });

// whiskers — three per side, splayed
for (const [i, [y0, y1]] of [[-9, -14], [0, 0], [9, 15]].entries()) {
  strokes.push({ name: `whisker-l${i + 1}`, pts: line(CX - 42, 286 + y0, CX - 158, 286 + y1) });
  strokes.push({ name: `whisker-r${i + 1}`, pts: line(CX + 42, 286 + y0, CX + 158, 286 + y1) });
}

// body — one continuous outline from under the left of the head to under the right
const bodyPts = [
  ...bez([CX - 92, 330], [CX - 168, 380], [CX - 196, 520], [CX - 172, 596], 70),
  ...bez([CX - 172, 596], [CX - 150, 640], [CX + 150, 640], [CX + 172, 596], 70),
  ...bez([CX + 172, 596], [CX + 196, 520], [CX + 168, 380], [CX + 92, 330], 70),
];
strokes.push({ name: 'body', pts: bodyPts });

// front legs — two soft vertical curves inside the chest
strokes.push({ name: 'leg-l', pts: bez([CX - 52, 470], [CX - 56, 540], [CX - 58, 585], [CX - 56, 606], 40) });
strokes.push({ name: 'leg-r', pts: bez([CX + 52, 470], [CX + 56, 540], [CX + 58, 585], [CX + 56, 606], 40) });

// paws — half-ellipse arcs sitting on the ground line
strokes.push({ name: 'paw-l', pts: arc(CX - 84, 612, 30, 22, Math.PI, Math.PI * 2, 34) });
strokes.push({ name: 'paw-r', pts: arc(CX + 84, 612, 30, 22, Math.PI, Math.PI * 2, 34) });

// tail — sweeps right, curls up, tip curls back in
strokes.push({
  name: 'tail',
  pts: bez([CX + 168, 570], [CX + 268, 600], [CX + 316, 500], [CX + 288, 410], 60)
    .concat(bez([CX + 288, 410], [CX + 266, 344], [CX + 196, 352], [CX + 190, 404], 34).slice(1)),
});

// ── output ─────────────────────────────────────────────────────────────────
const touches = strokes.reduce((s, k) => s + k.pts.length, 0);
const bbox = strokes.flatMap(s => s.pts).reduce((b, [x, y]) => ({
  x0: Math.min(b.x0, x), y0: Math.min(b.y0, y),
  x1: Math.max(b.x1, x), y1: Math.max(b.y1, y),
}), { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 });

fs.writeFileSync('cat-paths.js',
  `// generated — sitting cat for the agent-cursor drawing test\nexport const CAT = ${JSON.stringify(strokes)};\nexport const CAT_POINTS = ${touches};\nexport const CAT_BBOX = ${JSON.stringify(bbox)};\n`);

console.log('strokes:', strokes.length, 'points:', touches);
console.log('bbox:', bbox);
