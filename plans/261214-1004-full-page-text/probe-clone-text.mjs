import { chromium } from '/Users/vudev/Self-Works/chrome-agent-shell/node_modules/playwright/index.mjs';
import { pageText } from '/Users/vudev/Self-Works/chrome-agent-shell/extension/src/find.js';

const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(6);
const html = `<!doctype html><html><body>
<nav><a href="/">Home</a> <a href="/docs">Docs</a> NAV-MARKER</nav>
<main>
  <h1>Title</h1><p>Para one. ${filler}</p><p>Para two.</p>
  line A<br>line B
  <ul><li>item 1</li><li>item 2</li></ul>
  <table><tr><td>c1</td><td>c2</td></tr></table>
  <div style="display:none">HIDDEN-DISPLAY-NONE</div>
  <span hidden>HIDDEN-ATTR</span>
  <div style="visibility:hidden">HIDDEN-VISIBILITY</div>
  <my-card></my-card>
  <iframe srcdoc="<p>IFRAME-MARKER</p>"></iframe>
  <input aria-label="Email" value="secret@x.com">
</main>
<aside>ASIDE-MARKER</aside><footer>FOOTER-MARKER</footer>
<script>
customElements.define('my-card', class extends HTMLElement {
  constructor(){ super(); this.attachShadow({mode:'open'}).innerHTML='<p>SHADOW-MARKER</p>'; }
});
</script></body></html>`;

const browser = await chromium.launch({ executablePath: '/Users/vudev/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', headless: true });
const page = await browser.newPage();
await page.setContent(html);
await page.waitForTimeout(300);
const r = await page.evaluate(pageText, { maxChars: 20000 });
const live = await page.evaluate(() => document.querySelector('main').innerText);
console.log('--- pageText region:', r.region, 'totalChars:', r.totalChars);
console.log(JSON.stringify(r.text));
console.log('--- live main.innerText for comparison');
console.log(JSON.stringify(live));
for (const m of ['HIDDEN-DISPLAY-NONE','HIDDEN-ATTR','HIDDEN-VISIBILITY','SHADOW-MARKER','IFRAME-MARKER','NAV-MARKER','ASIDE-MARKER','FOOTER-MARKER','secret@x.com','line A\nline B','item 1\nitem 2'])
  console.log(m.padEnd(22), 'pageText:', r.text.includes(m), ' live:', live.includes(m));
await browser.close();
