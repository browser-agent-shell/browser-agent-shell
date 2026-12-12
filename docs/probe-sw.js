let running = false;
const log = [];
function push(o) { log.push(o); chrome.storage.local.set({ log }); }

async function run() {
  if (running) return;
  running = true;
  try {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:*/*' });
    if (!tabs.length) { push({ step: 'no-target-tab' }); running = false; return; }
    const tabId = tabs[0].id;
    push({ step: 'found-tab', tabId, url: tabs[0].url, title: tabs[0].title });

    await chrome.debugger.attach({ tabId }, '1.3');
    push({ step: 'attached' });
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {}).catch(() => {});

    const ax = await chrome.debugger.sendCommand({ tabId }, 'Accessibility.getFullAXTree', {});
    push({ step: 'ax-tree', nodes: ax.nodes.length });

    const ev = async (expr) => {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) return { error: r.exceptionDetails.text };
      return r.result.value;
    };

    const boxRaw = await ev(`JSON.stringify((()=>{const c=document.getElementById('c');const r=c.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})())`);
    push({ step: 'box-raw', boxRaw: String(boxRaw).slice(0, 120) });
    const b = JSON.parse(boxRaw);

    const pts = [[100,100],[200,150],[300,220],[420,180],[520,260]];
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x + pts[0][0], y: b.y + pts[0][1], button: 'left', buttons: 1, clickCount: 1 });
    for (const [px, py] of pts.slice(1)) {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + px, y: b.y + py, button: 'left', buttons: 1 });
    }
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x + pts.at(-1)[0], y: b.y + pts.at(-1)[1], button: 'left', buttons: 0, clickCount: 1 });
    push({ step: 'dispatched-mouse' });

    const res = await ev(`JSON.stringify((()=>{const c=document.getElementById('c');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let dark=0;for(let i=0;i<d.length;i+=4)if(d[i]<100)dark++;return {strokes:window.__strokes,darkPixels:dark,trusted:window.__trusted}})())`);
    push({ step: 'canvas-result', result: JSON.parse(res) });

    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(gid, { color: 'purple', title: 'Agent' });
    const g = await chrome.tabGroups.get(gid);
    push({ step: 'tab-group', gid, title: g.title, color: g.color });

    // keep attached for infobar screenshot
    push({ step: 'done' });
  } catch (e) {
    push({ step: 'error', message: String((e && e.message) || e) });
  }
  running = false;
}
chrome.runtime.onInstalled.addListener(run);
chrome.runtime.onStartup.addListener(run);
setTimeout(run, 3000);
