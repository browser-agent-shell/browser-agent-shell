import http from 'node:http';
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  body{margin:0;font:14px -apple-system,system-ui,sans-serif;background:#eef1f4;color:#0b1f2a}
  .wrap{padding:14px 18px}
  h1{font-size:14px;margin:0 0 8px;font-weight:650}
  canvas{background:#fff;border:1px solid #c9d3da;border-radius:8px;display:block}
</style></head><body><div class="wrap">
  <h1>browser-agent-shell — agent cursor draws a cat</h1>
  <canvas id="c" width="1080" height="640"></canvas>
</div>
<script>
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = '#0b1f2a'; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';

  window.__down = 0; window.__moves = 0; window.__ups = 0;
  window.__unpressedMoves = 0; window.__strayMoves = 0;
  window.__trusted = [];
  let drawing = false, prev = [0, 0];

  const pos = (e) => {
    const r = c.getBoundingClientRect();
    return [+(e.clientX - r.left).toFixed(1), +(e.clientY - r.top).toFixed(1)];
  };

  c.addEventListener('pointerdown', (e) => {
    window.__down++; window.__trusted.push(e.isTrusted);
    drawing = true; prev = pos(e);
    try { c.setPointerCapture(e.pointerId); } catch {}
  });

  c.addEventListener('pointermove', (e) => {
    if (!drawing) { window.__strayMoves++; return; }
    if (e.buttons === 0) { window.__unpressedMoves++; return; }
    window.__moves++;
    const p = pos(e);
    ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(p[0], p[1]); ctx.stroke();
    prev = p;
  });

  c.addEventListener('pointerup', (e) => {
    window.__ups++; drawing = false;
    try { c.releasePointerCapture(e.pointerId); } catch {}
  });
</script></body></html>`;
http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); s.end(html); })
  .listen(7822, '127.0.0.1', () => console.log('up 7822'));
