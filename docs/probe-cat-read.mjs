import { chromium } from '/Users/vudev/.nvm/versions/node/v22.20.0/lib/node_modules/playwright/index.mjs';
import fs from 'node:fs';
const browser = await chromium.connectOverCDP('http://127.0.0.1:9366');
const ctx = browser.contexts()[0];
for (let i = 0; i < 120; i++) {
  const sw = ctx.serviceWorkers().find(t => t.url().endsWith('/sw.js'));
  if (sw) {
    const out = await sw.evaluate(() => new Promise(r => chrome.storage.local.get(['log','shotA','shotB'], d => r(d))));
    if ((out.log || []).some(o => o.step === 'done' || o.step === 'error')) {
      fs.writeFileSync('/tmp/cat2/result.json', JSON.stringify(out.log, null, 2));
      if (out.shotA) fs.writeFileSync('/tmp/cat2/cat-only.png', Buffer.from(out.shotA, 'base64'));
      if (out.shotB) fs.writeFileSync('/tmp/cat2/cat-with-spiral.png', Buffer.from(out.shotB, 'base64'));
      console.log(JSON.stringify(out.log.filter(o => o.step !== 'stroke'), null, 2));
      await browser.close(); process.exit(0);
    }
  }
  await new Promise(r => setTimeout(r, 1000));
}
console.log('timeout'); await browser.close();
