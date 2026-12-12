import { chromium } from '/Users/vudev/.nvm/versions/node/v22.20.0/lib/node_modules/playwright/index.mjs';
const EXE = '/Users/vudev/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

// Reproduce the exact CSS from the probe overlay.
const html = `<!doctype html><html><body style="margin:0">
<div id="host" style="pointer-events:none"></div>
<script>
const root = document.getElementById('host').attachShadow({mode:'open'});
root.innerHTML = \`
<style>
:host{all:initial}
.cursor{position:fixed;left:0;top:0;width:22px;height:22px;margin:-2px 0 0 -2px;pointer-events:none;z-index:9}
.ring{position:fixed;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;
      border:2px solid #0C5C8C;pointer-events:none;z-index:8;will-change:transform}
.trail{position:fixed;left:0;top:0;width:8px;height:8px;margin:-4px 0 0 -4px;border-radius:50%;
       background:#0C5C8C;opacity:.3;pointer-events:none;z-index:7}
</style>
<div class="cursor"></div><div class="ring"></div><div class="trail"></div>\`;
window.__el = {
  cursor: root.querySelector('.cursor'),
  ring: root.querySelector('.ring'),
  trail: root.querySelector('.trail'),
};
</script></body></html>`;

const browser = await chromium.launch({ headless: true, executablePath: EXE });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
await page.setContent(html);

const rows = [];
for (const [x, y] of [[100, 100], [400, 300], [650, 520]]) {
  await page.evaluate(([x, y]) => {
    for (const el of Object.values(window.__el)) {
      el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
  }, [x, y]);
  await page.waitForTimeout(80);
  const r = await page.evaluate(() => {
    const box = (el) => { const b = el.getBoundingClientRect(); return {
      cx: +(b.x + b.width / 2).toFixed(2), cy: +(b.y + b.height / 2).toFixed(2),
      x0: +b.x.toFixed(2), y0: +b.y.toFixed(2), w: +b.width.toFixed(2), h: +b.height.toFixed(2) }; };
    return { cursor: box(window.__el.cursor), ring: box(window.__el.ring), trail: box(window.__el.trail) };
  });
  rows.push({ target: [x, y], ...r,
    ringOffset: { dx: +(r.ring.cx - x).toFixed(2), dy: +(r.ring.cy - y).toFixed(2) },
    cursorBoxOffset: { dx: +(r.cursor.x0 - x).toFixed(2), dy: +(r.cursor.y0 - y).toFixed(2) } });
}

console.log(JSON.stringify(rows, null, 2));
await browser.close();
