import { chromium } from '/Users/vudev/.nvm/versions/node/v22.20.0/lib/node_modules/playwright/index.mjs';
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const ctx = browser.contexts()[0];
const targets = ctx.serviceWorkers();
console.log('service workers:', targets.map(t => t.url().slice(0, 90)));
const sw = targets.find(t => t.url().includes('cjpjcaad'));
if (!sw) { console.log('probe SW not found'); process.exit(1); }
await new Promise(r => setTimeout(r, 3000));
const out = await sw.evaluate(() => new Promise(res => chrome.storage.local.get('log', d => res(d.log || []))));
console.log(JSON.stringify(out, null, 2));
await browser.close();
