// Shared e2e fixture: one browser, one page, extension granted and targeted.
//
// Every gate starts from exactly this state, so a gate failure is about the
// behaviour under test, not about setup drift.

import { launchWithExtension, startServer, swCall } from './_harness.mjs';

export async function fixture({ html, channel, viewport, extraArgs, headless } = {}) {
  const server = await startServer(html);
  const env = await launchWithExtension({ channel, viewport, extraArgs, headless });
  if (!env.sw) {
    const reason = env.extensionLoadError ?? 'no service worker';
    await env.close();
    await server.close();
    throw new Error(`extension did not load: ${reason}\n${env.stderrTail()}`);
  }
  const page = await env.newPage(server.url);
  await page.bringToFront();
  await page.waitForLoadState('domcontentloaded');

  // Wait for the viewport to stop changing before anything is measured.
  //
  // Chrome reports a taller innerHeight for the first ~150 ms after a window opens,
  // then settles (measured: 605 → 557 on stable, same window). A test that measured
  // during that window saw elements as "comfortably visible" that were in fact below
  // the fold, and the click that followed landed on nothing. This is why the same
  // gate passed on Chrome for Testing and failed on stable: different settle timing,
  // not different behaviour.
  let previous = -1;
  for (let i = 0; i < 30; i++) {
    const height = await page.evaluate(() => window.innerHeight).catch(() => -1);
    if (height === previous && height > 0) break;
    previous = height;
    await page.waitForTimeout(50);
  }

  const tabId = await env.sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const match = tabs.find((t) => t.url === url) ?? tabs.find((t) => t.url?.startsWith(new URL(url).origin));
    return match?.id ?? null;
  }, server.url);

  if (!tabId) throw new Error('extension cannot see the test tab');

  await swCall(env.sw, 'grant', server.origin);
  await swCall(env.sw, 'tabsSelect', tabId);

  return {
    server,
    env,
    sw: env.sw,
    page,
    tabId,
    origin: server.origin,
    url: server.url,
    call: (name, ...args) => swCall(env.sw, name, ...args),
    async close() {
      await env.close();
      await server.close();
    },
  };
}

/** A page with a button, a counter that records trust, and space to move. */
export const BUTTON_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>gate page</title><style>
  html,body{margin:0;height:100%;font:14px system-ui;background:#fff;color:#0b1f2a}
  #btn{position:absolute;left:200px;top:260px;width:140px;height:44px;font:inherit}
  #counter{position:absolute;left:200px;top:330px}
</style></head><body>
<h1 style="margin:12px">gate page</h1>
<button id="btn">Press me</button>
<div id="counter">clicks: 0</div>
<script>
  window.__clicks = 0;
  window.__trusted = [];
  const btn = document.getElementById('btn');
  const out = document.getElementById('counter');
  btn.addEventListener('click', (e) => {
    window.__clicks += 1;
    window.__trusted.push(e.isTrusted);
    out.textContent = 'clicks: ' + window.__clicks;
  });
  window.__overlayHost = () => document.getElementById('__agent_shell_overlay');
</script></body></html>`;

/** Read state the page itself observed (never our own bookkeeping). */
export async function pageState(page) {
  return page.evaluate(() => ({
    clicks: window.__clicks,
    trusted: window.__trusted,
    counter: document.getElementById('counter')?.textContent ?? null,
  }));
}

export async function centerOf(page, selector) {
  return page.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, box: { x: r.x, y: r.y, w: r.width, h: r.height } };
  }, selector);
}
