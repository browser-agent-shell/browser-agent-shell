const log = [];
const push = (o) => { log.push(o); chrome.storage.local.set({ log }); };

async function run() {
  try {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:*/*' });
    if (!tabs.length) { push({ step: 'no-tab' }); return; }
    const tabId = tabs[0].id;
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {});

    const ev = async (expr) => {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? { err: r.exceptionDetails.text } : r.result.value;
    };

    // overlay present in DOM?
    push({ step: 'overlay-host', present: await ev(`!!document.getElementById('__agent_overlay_host')`) });

    // pointer-events must be none everywhere in the overlay
    push({ step: 'pointer-events', hostPe: await ev(`document.getElementById('__agent_overlay_host').style.pointerEvents`), pe: await ev(`(()=>{
      const h=document.getElementById('__agent_overlay_host');
      return getComputedStyle(h).pointerEvents;
    })()`) });

    // move agent cursor, then press on the page button
    await chrome.tabs.sendMessage(tabId, { type: "agent-cursor", x: 420, y: 300, pressed: false }).catch(e => push({ step: "msg-fail1", m: String(e.message) }));
    const btn = JSON.parse(await ev(`(()=>{const b=document.getElementById('b');const r=b.getBoundingClientRect();
      return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})})()`));
    await chrome.tabs.sendMessage(tabId, { type: "agent-cursor", x: Math.round(btn.x), y: Math.round(btn.y), pressed: true });
    await new Promise(r => setTimeout(r, 500));

    const before = await ev(`window.__clicks`);
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: btn.x, y: btn.y, button: 'left', buttons: 1, clickCount: 1 });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: btn.x, y: btn.y, button: 'left', buttons: 0, clickCount: 1 });
    await new Promise(r => setTimeout(r, 300));

    push({ step: 'click-through', before, after: await ev(`window.__clicks`) });

    // badge label + whale-blue border, reported by the content script itself
    const ui = await chrome.tabs.sendMessage(tabId, { type: 'agent-cursor', x: Math.round(btn.x), y: Math.round(btn.y), pressed: false });
    push({ step: 'ui-state', ui });

    // can the page remove the overlay via its own CSS/JS?
    push({ step: 'page-cannot-reach', shadow: await ev(`(()=>{
      const h=document.getElementById('__agent_overlay_host');
      try { const s=h.shadowRoot; return s===null ? 'closed(no access)' : 'OPEN(leak)'; }
      catch(e){ return 'throws'; }
    })()`) });

    push({ step: 'done' });
  } catch (e) {
    push({ step: 'error', message: String((e && e.message) || e) });
  }
}
chrome.runtime.onInstalled.addListener(run);
setTimeout(run, 2500);
