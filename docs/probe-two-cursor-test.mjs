import { chromium } from '/Users/vudev/.nvm/versions/node/v22.20.0/lib/node_modules/playwright/index.mjs';
import { execSync } from 'node:child_process';
const EXE = '/Users/vudev/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

const browser = await chromium.launch({ headless: false, executablePath: EXE, args: ['--window-size=1100,800'] });
const page = await browser.newPage({ viewport: { width: 1080, height: 740 } });

await page.setContent(`<!doctype html><html lang="en"><body style="margin:0">
<canvas id="c" width="1040" height="700" style="display:block"></canvas>
<script>
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0,0,c.width,c.height);
  ctx.strokeStyle = '#0b1f2a'; ctx.lineWidth = 3; ctx.lineCap = 'round';
  window.__ev = [];            // every pointermove the page sees
  window.__drawn = 0;          // segments actually drawn
  let drawing = false, prev = [0,0];

  const pos = (e) => { const r = c.getBoundingClientRect();
    return [+(e.clientX - r.left).toFixed(1), +(e.clientY - r.top).toFixed(1)]; };

  c.addEventListener('pointerdown', (e) => {
    drawing = true; const p = pos(e); prev = p;
    try { c.setPointerCapture(e.pointerId); } catch {}
  });
  c.addEventListener('pointermove', (e) => {
    const p = pos(e);
    if (window.__ev.length < 5000) {
      window.__ev.push({ buttons: e.buttons, isTrusted: e.isTrusted, x: p[0], y: p[1] });
    }
    if (!drawing) return;
    // NO guard here on purpose: draw every move, exactly the naive harness
    ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(p[0], p[1]); ctx.stroke();
    window.__drawn++;
    prev = p;
  });
  c.addEventListener('pointerup', (e) => {
    drawing = false; try { c.releasePointerCapture(e.pointerId); } catch {}
  });
</script></body></html>`);
await page.waitForTimeout(500);

const cdp = await page.context().newCDPSession(page);
const box = await page.locator('#c').boundingBox();
const viewportOrigin = { x: box.x, y: box.y };

// a clean horizontal sweep in the lower half of the canvas
const pts = [];
for (let i = 0; i <= 90; i++) pts.push([box.x + 90 + i * 9, box.y + 520]);

await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pts[0][0], y: pts[0][1], button: 'left', buttons: 1, clickCount: 1 });

const windowPos = await page.evaluate(() => ({ sx: window.screenX, sy: window.screenY }));
const chromeShift = { x: windowPos.sx, y: windowPos.sy };

let perturbed = 0;
for (let i = 1; i < pts.length; i++) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[i][0], y: pts[i][1], button: 'none', buttons: 1 });

  // halfway through, yank the REAL OS cursor across the window — the user's mouse
  if (i === 30) {
    for (let k = 0; k < 10; k++) {
      const sx = Math.round(chromeShift.x + 500 + k * 12);
      const sy = Math.round(chromeShift.y + 180 + k * 8);
      try { execSync(`cliclick m:${sx},${sy}`, { stdio: 'ignore' }); perturbed++; } catch {}
      await new Promise(r => setTimeout(r, 12));
    }
  }
  await new Promise(r => setTimeout(r, 8));
}
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pts.at(-1)[0], y: pts.at(-1)[1], button: 'left', buttons: 0, clickCount: 1 });
await page.waitForTimeout(400);

const out = await page.evaluate(() => {
  const ev = window.__ev;
  return {
    totalMoves: ev.length,
    withButton: ev.filter(e => e.buttons === 1).length,
    noButton: ev.filter(e => e.buttons === 0).length,
    noButtonSamples: ev.filter(e => e.buttons === 0).slice(0, 6),
    drawnSegments: window.__drawn,
    allTrusted: ev.every(e => e.isTrusted),
  };
});
console.log('CDP moves dispatched: 90');
console.log('OS cursor moves injected mid-stroke:', perturbed);
console.log(JSON.stringify(out, null, 2));

await page.screenshot({ path: '/tmp/twocursor/two-cursors.png' });
await browser.close();
