// Shared Playwright harness for browser-agent-shell e2e gates.
//
// Design notes:
//  - The extension is loaded the way each Chrome build actually allows:
//      * Chrome for Testing: --load-extension on the command line.
//      * Chrome stable 137+: the flag is ignored (verified on 159.0.8154.58),
//        so the CDP `Extensions.loadUnpacked` command is used instead. That
//        needs --enable-unsafe-extension-debugging on the owned profile.
//    Both end up with the same extension ID because manifest.json carries a
//    fixed `key`.
//  - Chrome is spawned directly and Playwright connects over CDP, so the test
//    can also talk to the browser target (load the extension, open tabs, attach
//    a second debugger to prove DEVTOOLS_CONFLICT).
//  - Coordinates are always CSS pixels relative to the layout viewport, the same
//    system Input.dispatchMouseEvent uses. Never multiply by devicePixelRatio.
//  - Runs headless by default (see launchWithExtension), so a gate run is silent.
//  - Page state is measured through the extension's own debugger session, so a
//    gate proves the product path rather than a test-only side channel.
//  - Headless also removes the OS pointer from the picture: in a headless window
//    Chrome cannot synthesise the press-time pointermove it emits at the real
//    cursor position when a window is on screen, so detection tests measure the
//    product instead of the desktop.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { extensionIdFromManifest } from '../../scripts/stable-profile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const EXT_PATH = path.join(ROOT, 'extension');

const STABLE_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export const EXT_ID = extensionIdFromManifest(
  JSON.parse(fs.readFileSync(path.join(EXT_PATH, 'manifest.json'), 'utf8')),
);

export function findChromeForTesting() {
  if (process.env.CHROME_FOR_TESTING) return process.env.CHROME_FOR_TESTING;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(cache)) throw new Error(`no Playwright browser cache at ${cache}`);
  const candidates = fs
    .readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const dir of candidates) {
    for (const exe of [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    ]) {
      const p = path.join(cache, dir, exe);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('no Chrome for Testing build in Playwright cache');
}

export function resolveChrome(channel) {
  // Any Chromium binary can be named directly, so the same gates can be pointed at
  // Edge or Brave without teaching this file about each vendor's install path.
  // That is what turns "should work in other browsers" into a measurement.
  if (process.env.CODEWHALE_CHROME_BIN) return process.env.CODEWHALE_CHROME_BIN;
  if (channel === 'stable') return STABLE_PATH;
  if (channel === 'testing') return findChromeForTesting();
  throw new Error(`unknown channel ${channel}`);
}

export function chromeVersion(executablePath) {
  try {
    return execFileSync(executablePath, ['--version'], { encoding: 'utf8' }).trim();
  } catch (err) {
    return `unknown (${err.message})`;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const COMMON_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  // Never touch the login keychain.
  //
  // The harness gives each browser a throwaway HOME so it cannot find the native
  // messaging host this machine installed. That also hides the keychain search list,
  // which on macOS lives at ~/Library/Preferences/com.apple.security.plist: measured,
  // `security list-keychains` under that HOME returns only the System keychain. Chromium
  // then has nowhere to store its cookie-encryption key and puts up a modal dialog per
  // launch, "A keychain cannot be found to store Chromium", which blocked the person at
  // the machine instead of failing a gate. A mock keychain keeps the traffic in memory.
  '--use-mock-keychain',
  '--password-store=basic',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion',
  '--hide-crash-restore-bubble',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDevtools(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(120);
  }
  throw new Error(`Chrome did not expose the DevTools endpoint on ${port}`);
}

/** Minimal browser-target CDP client over Node's global WebSocket. */
class BrowserCdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
  }
  async connect() {
    this.sock = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.sock.addEventListener('open', resolve, { once: true });
      this.sock.addEventListener('error', reject, { once: true });
    });
    this.sock.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        msg.error ? waiter.reject(new Error(msg.error.message)) : waiter.resolve(msg.result);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sock.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    this.sock?.close();
  }
}

/**
 * Launch Chrome with the extension installed and hand back a driver that talks
 * to the browser target, the Playwright context and the extension worker.
 */
export async function launchWithExtension({
  // Headless by default: a gate run must not steal focus or flash windows on the
  // machine it runs on. CASE_HEADFUL=1 flips it back for debugging a gate by eye.
  //
  // One exception is enforced by the test that needs it, not by an env var: the
  // control-lease gate drives the *real* OS mouse, which needs a real window, so
  // it asks for `headless: false` itself.
  headless = process.env.CASE_HEADFUL === '1' ? false : true,
  channel = process.env.CODEWHALE_CHROME || 'testing',
  viewport = { width: 1280, height: 860 },
  extension = true,
  freshProfile = true,
  extraArgs = [],
} = {}) {
  const executablePath = resolveChrome(channel);
  const userDataDir =
    channel === 'stable' && !freshProfile
      ? process.env.CAS_STABLE_PROFILE ||
        path.join(os.homedir(), '.browser-agent-shell', 'stable-profile')
      : fs.mkdtempSync(path.join(os.tmpdir(), 'cas-'));
  fs.mkdirSync(userDataDir, { recursive: true });

  const port = await freePort();
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    '--enable-unsafe-extension-debugging',
    ...COMMON_ARGS,
    // Honour the requested viewport. Without this the window keeps Chrome's
    // default size (~756x413 on this machine), so a test page laid out for
    // 1000x800 has its lower half outside the viewport and elementFromPoint()
    // returns null - which looked like a product bug several times.
    `--window-size=${viewport.width},${viewport.height}`,
    ...(headless ? ['--headless=new'] : []),
    ...extraArgs,
  ];
  // Chrome for Testing still honours the flag; stable ignores it (137+).
  const explicitBinary = Boolean(process.env.CODEWHALE_CHROME_BIN);
  if (extension && (channel === 'testing' || explicitBinary)) {
    args.push(`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`);
  }
  args.push('about:blank');

  // Give the browser its own HOME.
  //
  // Native messaging host manifests live under ~/Library/Application Support/<browser>/,
  // so a browser started with the real HOME finds the host this machine installed and
  // connects to the real daemon. Chrome for Testing never noticed because its manifests
  // live in a different folder, but a gate run on real Edge picked up the developer's own
  // daemon: the panel showed "connected" when the gate expected the setup block, and MCP
  // calls went to port 8899 instead of the fixture's port. That made the result depend on
  // what the person running it had installed.
  //
  // With HOME pointed inside the throwaway profile the lookup finds nothing, so every
  // gate sees the same empty machine. Measured on Edge 159: 4 failures before, 0 after.
  const proc = spawn(executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: userDataDir },
  });
  const stderr = [];
  proc.stderr.on('data', (b) => stderr.push(b.toString()));

  const version = await waitForDevtools(port).catch((err) => {
    proc.kill('SIGKILL');
    throw new Error(`${err.message}\n${stderr.join('').slice(-2000)}`);
  });

  const browserCdp = await new BrowserCdp(version.webSocketDebuggerUrl).connect();

  let extensionLoadError = null;
  if (extension && channel !== 'testing' && !explicitBinary) {
    try {
      const res = await browserCdp.send('Extensions.loadUnpacked', { path: EXT_PATH });
      if (!res?.id) throw new Error('Extensions.loadUnpacked returned no id');
      if (res.id !== EXT_ID) {
        throw new Error(`extension id ${res.id} does not match manifest key (${EXT_ID})`);
      }
    } catch (err) {
      extensionLoadError = err.message;
    }
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];

  let sw = null;
  if (extension && !extensionLoadError) {
    sw = await waitForServiceWorker(context, { timeoutMs: 20000 }).catch((err) => {
      extensionLoadError = err.message;
      return null;
    });
  }

  const env = {
    browser,
    browserCdp,
    context,
    sw,
    // The OS process of the browser we launched. A gate that drives the real
    // pointer needs to raise this exact window first: with other Chrome windows on
    // the machine, an unraised test window receives none of the pointer's moves and
    // the gate measures the desktop's z-order instead of the product.
    pid: proc.pid,
    userDataDir,
    executablePath,
    port,
    channel,
    chromeVersion: version.Browser,
    extensionLoadError,
    stderrTail: () => stderr.join('').slice(-4000),
    get page() {
      const pages = context.pages().filter((p) => !p.url().startsWith('chrome-extension://'));
      return pages.at(-1) || null;
    },
    async newPage(url, { viewport: vp } = {}) {
      const page = await context.newPage();
      if (vp) await page.setViewportSize(vp);
      if (url) await page.goto(url, { waitUntil: 'domcontentloaded' });
      return page;
    },
    /** Attach a second (DevTools-like) debugger to a tab, to prove conflict handling. */
    async attachFakeDevtools(url) {
      const { targetId } = await browserCdp.send('Target.createTarget', { url });
      const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: true });
      return {
        targetId,
        sessionId,
        detach: () => browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}),
      };
    },
    async close() {
      await browser.close().catch(() => {});

      // Wait for the process to actually die, then force it.
      //
      // `proc.killed` is true the moment kill() is *called*, not when the process
      // has exited - so `if (!proc.killed) proc.kill('SIGKILL')` was dead code and
      // Chrome survived every test. Measured after a few hundred runs: 4623 leftover
      // profile directories and a dozen live Chrome for Testing processes, because
      // each leaked browser still held its own profile. That pressure is what made
      // an unrelated panel test die in setup with "browser has been closed" - the
      // flake was the harness, not the product.
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill('SIGTERM');
      const graceful = await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]);
      if (!graceful) {
        proc.kill('SIGKILL');
        await Promise.race([exited, sleep(2000)]);
      }
      if (!(channel === 'stable' && !freshProfile)) {
        // Chrome keeps writing to the profile for a moment after close; a failed
        // cleanup must not fail the test.
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
        } catch {
          /* temp dir left for the OS */
        }
      }
    },
  };
  return env;
}

export async function waitForServiceWorker(context, { timeoutMs = 15000 } = {}) {
  const mine = context.serviceWorkers().find((w) => w.url().includes(`chrome-extension://${EXT_ID}/`));
  if (mine) return mine;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sw = await context.waitForEvent('serviceworker', { timeout: 1000 }).catch(() => null);
    if (sw?.url().includes(`chrome-extension://${EXT_ID}/`)) return sw;
    const found = context.serviceWorkers().find((w) => w.url().includes(`chrome-extension://${EXT_ID}/`));
    if (found) return found;
  }
  throw new Error(`extension service worker did not start within ${timeoutMs}ms`);
}

/** Read the extension's own log from chrome.storage.local. */
export async function readSwLog(sw) {
  const { log = [] } = await sw.evaluate(() => chrome.storage.local.get('log'));
  return log;
}

export async function clearSwLog(sw) {
  await sw.evaluate(() => chrome.storage.local.set({ log: [] }));
}

/** Read a chrome.storage key set by the extension. */
export async function readStorage(sw, key, area = 'session') {
  return sw.evaluate(([k, a]) => chrome.storage[a].get(k), [key, area]).then((o) => o[key]);
}

/**
 * Call a function exposed by the service worker on globalThis.__agentShell.
 * Tests drive the product through the same entry points the daemon uses.
 */
export async function swCall(sw, name, ...args) {
  return sw.evaluate(
    async ([fn, a]) => {
      let api = globalThis.__agentShell;
      if (!api) throw new Error('__agentShell test bridge is not exposed by the service worker');
      for (const part of String(fn).split('.')) {
        api = api?.[part];
        if (api === undefined) throw new Error(`no __agentShell.${fn}`);
      }
      if (typeof api !== 'function') throw new Error(`__agentShell.${fn} is not a function`);
      return api(...a);
    },
    [name, args],
  );
}

/** Raw CDP session for a page, for proving what the page itself observes. */
export async function cdp(context, page) {
  return context.newCDPSession(page);
}

/**
 * Drag through raw CDP: press → move… → release.
 * buttons: 1 while pressed, 0 on release, per the phase 01 contract.
 */
export async function dispatchDrag(session, points, { stepDelayMs = 9, button = 'left' } = {}) {
  const [first, ...rest] = points;
  await session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: first.x,
    y: first.y,
    button,
    buttons: 1,
    clickCount: 1,
  });
  for (const p of rest) {
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: p.x,
      y: p.y,
      button: 'none',
      buttons: 1,
    });
    if (stepDelayMs) await sleep(stepDelayMs);
  }
  const last = points.at(-1);
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: last.x,
    y: last.y,
    button,
    buttons: 0,
    clickCount: 1,
  });
}

/**
 * Measure the overlay as the browser laid it out. The overlay lives in a closed
 * shadow root, so the page cannot see it; the content script measures it and
 * answers over the extension message channel.
 */
export async function measureOverlay(sw, { tabId } = {}) {
  return sw.evaluate(async (tid) => {
    let id = tid;
    if (!id) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      id = active?.id;
    }
    if (!id) return null;
    try {
      return await chrome.tabs.sendMessage(id, { type: 'agent-probe' });
    } catch {
      return null;
    }
  }, tabId ?? null);
}

/** Deterministic static pages for gates. */
export async function startServer(html, { port = 0 } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(typeof html === 'function' ? html(req) : html);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const realPort = server.address().port;
  return {
    port: realPort,
    origin: `http://127.0.0.1:${realPort}`,
    url: `http://127.0.0.1:${realPort}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Snapshot text of a message channel message, for asserting failures. */
export function messageError(err) {
  return String(err?.message ?? err);
}

export { sleep };
