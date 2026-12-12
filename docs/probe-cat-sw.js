import { CAT, CAT_POINTS } from './cat-paths.js';

const log = [];
const push = (o) => { log.push(o); chrome.storage.local.set({ log }); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let ran = false;

async function run() {
  if (ran) return; ran = true;
  try {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:*/*' });
    if (!tabs.length) { push({ step: 'no-tab' }); return; }
    const tabId = tabs[0].id;
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {});

    const msg = (m) => chrome.tabs.sendMessage(tabId, { type: 'agent-cursor', ...m });
    const ev = async (expr) => {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? { err: r.exceptionDetails.text } : r.result.value;
    };

    // canvas origin in viewport coords, so paths land where we designed them
    const origin = JSON.parse(await ev(
      `(()=>{const r=document.getElementById('c').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y})})()`));
    push({ step: 'origin', origin, strokes: CAT.length, points: CAT_POINTS });

    const mouse = (type, x, y, extra = {}) => chrome.debugger.sendCommand({ tabId },
      'Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', ...extra });

    await msg({ mode: 'glide', x: origin.x, y: origin.y, label: 'Agent is drawing — glide' });
    await msg({ op: 'startSample' });

    let dispatched = 0;
    const t0 = Date.now();
    for (let si = 0; si < CAT.length; si++) {
      const pts = CAT[si].pts.map(([x, y]) => [x + origin.x, y + origin.y]);
      await msg({ x: pts[0][0], y: pts[0][1], pressed: true });
      await mouse('mousePressed', pts[0][0], pts[0][1], { button: 'left', buttons: 1, clickCount: 1 });
      dispatched++;
      for (let i = 1; i < pts.length; i++) {
        await msg({ x: pts[i][0], y: pts[i][1] });
        await mouse('mouseMoved', pts[i][0], pts[i][1], { button: 'none', buttons: 1 });
        dispatched++;
        await sleep(9);
      }
      const last = pts[pts.length - 1];
      await mouse('mouseReleased', last[0], last[1], { button: 'left', buttons: 0, clickCount: 1 });
      await msg({ pressed: false });
      if (si % 6 === 0) push({ step: 'stroke', n: si + 1, name: CAT[si].name });
    }
    await sleep(800);
    const wallA = Date.now() - t0;
    const statsA = await msg({ op: 'stopSample' });
    push({ step: 'pass-A', mode: 'glide', dispatched, wallMs: wallA, stats: statsA });

    // capture the canvas exactly, through CDP (no OS screenshot, no window crop)
    const clip = JSON.parse(await ev(
      `(()=>{const r=document.getElementById('c').getBoundingClientRect();
        return JSON.stringify({x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height),scale:1})})()`));
    const shotA = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot',
      { format: 'png', clip, captureBeyondViewport: true });
    await chrome.storage.local.set({ shotA: shotA.data });
    push({ step: 'shot-A', bytes: shotA.data.length, clip });

    // pass B: a small spiral far from the cat, immediate mode
    await msg({ mode: 'immediate', label: 'Agent is drawing — immediate' });
    await msg({ op: 'startSample' });
    const spiral = [];
    for (let i = 0; i <= 150; i++) {
      const a = (i / 150) * Math.PI * 5;
      const r = 10 + i * 0.62;
      spiral.push([+(215 + r * Math.cos(a)).toFixed(1), +(470 + r * Math.sin(a)).toFixed(1)]);
    }
    const t1 = Date.now();
    let dB = 0;
    await msg({ x: spiral[0][0] + origin.x, y: spiral[0][1] + origin.y, pressed: true });
    await mouse('mousePressed', spiral[0][0] + origin.x, spiral[0][1] + origin.y, { button: 'left', buttons: 1, clickCount: 1 });
    dB++;
    for (let i = 1; i < spiral.length; i++) {
      await msg({ x: spiral[i][0] + origin.x, y: spiral[i][1] + origin.y });
      await mouse('mouseMoved', spiral[i][0] + origin.x, spiral[i][1] + origin.y, { button: 'none', buttons: 1 });
      dB++;
      await sleep(6);
    }
    const lb = spiral.at(-1);
    await mouse('mouseReleased', lb[0] + origin.x, lb[1] + origin.y, { button: 'left', buttons: 0, clickCount: 1 });
    await msg({ pressed: false });
    await sleep(400);
    push({ step: 'pass-B', mode: 'immediate', dispatched: dB, wallMs: Date.now() - t1, stats: await msg({ op: 'stopSample' }) });

    await msg({ label: 'Agent is controlling this tab' });
    push({ step: 'ui', ui: await msg({ op: 'state' }) });

    const shotB = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot',
      { format: 'png', clip, captureBeyondViewport: true });
    await chrome.storage.local.set({ shotB: shotB.data });
    push({ step: 'shot-B', bytes: shotB.data.length });

    const final = JSON.parse(await ev(`(()=>{const c=document.getElementById('c');
      const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
      let dark=0; for(let i=0;i<d.length;i+=4) if(d[i]<128) dark++;
      return JSON.stringify({darkPixels:dark,downs:window.__down,moves:window.__moves,ups:window.__ups,
        unpressed:window.__unpressedMoves,stray:window.__strayMoves,
        trustedAll:window.__trusted.every(Boolean),trustedN:window.__trusted.length})})()`));
    push({ step: 'canvas', canvas: final });

    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(gid, { color: 'blue', title: 'Agent' });
    push({ step: 'tab-group', gid });
    push({ step: 'done' });
  } catch (e) {
    push({ step: 'error', message: String((e && e.message) || e) });
  }
}

chrome.runtime.onInstalled.addListener(run);
setTimeout(run, 2500);
