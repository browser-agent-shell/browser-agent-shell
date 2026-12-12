import { chromium } from '/Users/vudev/.nvm/versions/node/v22.20.0/lib/node_modules/playwright/index.mjs';
import { execSync } from 'node:child_process';
const EXE = '/Users/vudev/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

const browser = await chromium.launch({ headless: false, executablePath: EXE, args: ['--window-size=900,600'] });
const page = await browser.newPage({ viewport: { width: 880, height: 540 } });
await page.setContent(`<!doctype html><html lang="en"><body style="margin:0;padding:24px">
<input id="i" style="font-size:16px;padding:8px;width:400px">
<script>
  window.__k = [];
  document.addEventListener('keydown', (e) => {
    window.__k.push({ key: e.key, isTrusted: e.isTrusted,
      srcCap: e.sourceCapabilities ? 'hasCap' : 'noCap',
      repeat: e.repeat });
  }, true);
</script></body></html>`);
await page.waitForTimeout(300);
execSync(`osascript -e 'tell application "Google Chrome for Testing" to activate'`, { stdio: 'ignore' });
await page.waitForTimeout(800);
await page.click('#i');
await page.waitForTimeout(300);

const cdp = await page.context().newCDPSession(page);

// 1) Enter via CDP
await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await page.waitForTimeout(400);
const n1 = await page.evaluate(() => window.__k.length);

// 2) Enter via OS
try { execSync('cliclick kp:return', { stdio: 'ignore' }); } catch (e) { console.log('cliclick err:', e.message); }
await page.waitForTimeout(700);
const log = await page.evaluate(() => window.__k);

console.log('CDP keydown:', JSON.stringify(log.slice(0, n1)));
console.log('OS  keydown:', JSON.stringify(log.slice(n1)));
console.log('OS reached page:', log.length > n1);
if (log.length > n1) {
  const a = log[0], b = log[n1];
  const diffs = Object.keys(a).filter(k => a[k] !== b[k]);
  console.log('differing fields:', diffs.length ? diffs : 'NONE — indistinguishable');
}
await browser.close();
