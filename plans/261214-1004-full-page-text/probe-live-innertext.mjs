import { chromium } from '/Users/vudev/Self-Works/chrome-agent-shell/node_modules/playwright/index.mjs';
const browser = await chromium.launch({ executablePath: '/Users/vudev/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' });
const page = await browser.newPage();
await page.setContent(`<main><p>A</p><input value="V-INPUT"><textarea>V-TEXTAREA-DEFAULT</textarea>
<select><option>V-OPT1</option><option selected>V-OPT2</option></select>
<div contenteditable>V-CE</div><button>Btn</button></main>`);
await page.fill('textarea', 'V-TYPED');
console.log(JSON.stringify(await page.evaluate(() => document.querySelector('main').innerText)));
await browser.close();
