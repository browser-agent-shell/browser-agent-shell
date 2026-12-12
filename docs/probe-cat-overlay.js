// Agent overlay + motion sampler.
// Whale blue (#0C5C8C). English labels. Closed shadow root, pointer-events none.
(() => {
  if (window.__agentOverlayInstalled) return;
  window.__agentOverlayInstalled = true;

  const WHALE = 'rgb(12 92 140)';
  const WHALE_DEEP = 'rgb(6 54 84)';
  const WHALE_GLOW = 'rgba(12, 92, 140, 0.17)';
  const WHALE_SOFT = 'rgba(12, 92, 140, 0.42)';

  const host = document.createElement('div');
  host.id = '__agent_overlay_host';
  host.style.pointerEvents = 'none';
  host.setAttribute('aria-hidden', 'true');
  const root = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .frame { position: fixed; inset: 0; border: 3px solid ${WHALE};
      box-shadow: inset 0 0 0 1px ${WHALE_SOFT}, inset 0 0 44px ${WHALE_GLOW};
      pointer-events: none; z-index: 2147483647; transition: opacity .18s ease; }
    .badge { position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
      font: 600 12px/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      color: #fff; background: ${WHALE}; padding: 5px 12px; border-radius: 999px;
      white-space: nowrap; box-shadow: 0 2px 10px rgba(0,0,0,.28);
      pointer-events: none; z-index: 2147483647; }
    .cursor { position: fixed; left: 0; top: 0; width: 22px; height: 22px; margin: -2px 0 0 -2px;
      pointer-events: none; z-index: 2147483647; will-change: transform;
      filter: drop-shadow(0 1px 3px rgba(0,0,0,.45)); }
    .ring { position: fixed; left: 0; top: 0; width: 34px; height: 34px;
      margin: -17px 0 0 -17px; border-radius: 50%; border: 2px solid ${WHALE};
      opacity: .55; pointer-events: none; z-index: 2147483646; will-change: transform, opacity, scale;
      transition: opacity .12s ease, scale .12s ease; }
    .ring[data-pressed="1"] { opacity: 1; scale: .72; }
    .trail { position: fixed; left: 0; top: 0; width: 8px; height: 8px; margin: -4px 0 0 -4px;
      border-radius: 50%; background: ${WHALE}; opacity: .30; pointer-events: none;
      z-index: 2147483646; will-change: transform; }
  `;

  const frame = document.createElement('div'); frame.className = 'frame';
  const badge = document.createElement('div'); badge.className = 'badge';
  badge.textContent = 'Agent is controlling this tab';
  const ring = document.createElement('div'); ring.className = 'ring';
  const trail = document.createElement('div'); trail.className = 'trail';
  const cursor = document.createElement('div'); cursor.className = 'cursor';
  cursor.innerHTML = `<svg viewBox="0 0 22 22" width="22" height="22">
      <path d="M2 2 L2 17.5 L6.4 13.6 L9.2 20 L12.1 18.7 L9.4 12.5 L15.3 12.2 Z"
            fill="${WHALE}" stroke="${WHALE_DEEP}" stroke-width="1.3" stroke-linejoin="round"/></svg>`;

  root.append(style, frame, badge, ring, trail, cursor);
  document.documentElement.appendChild(host);

  // ── motion state ────────────────────────────────────────────────────────
  const rendered = { x: 0, y: 0 };
  let target = { x: 0, y: 0 };
  let mode = 'glide';            // 'glide' | 'immediate'
  let ease = 0.42;               // glide factor per frame
  let sampling = null;
  let lastMoveAt = 0;
  let idleJumpMs = 2000;

  function apply() {
    const t = `translate3d(${rendered.x}px, ${rendered.y}px, 0)`;
    cursor.style.transform = t;
    ring.style.transform = t;
    trail.style.transform = `translate3d(${lastTrail.x}px, ${lastTrail.y}px, 0)`;
  }
  const lastTrail = { x: 0, y: 0 };

  function tick(now) {
    const dx = target.x - rendered.x;
    const dy = target.y - rendered.y;
    const dist = Math.hypot(dx, dy);

    if (mode === 'immediate' || dist < 0.5) {
      rendered.x = target.x; rendered.y = target.y;
    } else {
      // trail lags further behind, purely visual
      lastTrail.x += (rendered.x - lastTrail.x) * 0.18;
      lastTrail.y += (rendered.y - lastTrail.y) * 0.18;
      const step = Math.max(1, dist * ease);   // px per frame, floor so it never crawls
      const k = Math.min(1, step / dist);
      rendered.x += dx * k;
      rendered.y += dy * k;
    }
    apply();

    if (sampling) {
      sampling.frames.push({
        t: now,
        tx: target.x, ty: target.y,
        rx: rendered.x, ry: rendered.y,
        d: Math.hypot(target.x - rendered.x, target.y - rendered.y),
      });
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  const api = {
    move(x, y) {
      target = { x, y };
      const now = performance.now();
      if (now - lastMoveAt > idleJumpMs) { rendered.x = x; rendered.y = y; }
      lastMoveAt = now;
      if (mode === 'immediate') { rendered.x = x; rendered.y = y; apply(); }
    },
    press() { ring.dataset.pressed = '1'; },
    release() { ring.dataset.pressed = '0'; },
    setLabel(t) { badge.textContent = t; },
    setMode(m) { mode = m === 'immediate' ? 'immediate' : 'glide'; },
    startSample() { sampling = { frames: [] }; },
    stopSample() {
      const s = sampling; sampling = null;
      if (!s || !s.frames.length) return null;
      const f = s.frames;
      const devs = f.map(x => x.d).sort((a, b) => a - b);
      const deltas = [];
      for (let i = 1; i < f.length; i++) deltas.push(f[i].t - f[i - 1].t);
      const sortedD = [...deltas].sort((a, b) => a - b);
      const median = sortedD.length ? sortedD[Math.floor(sortedD.length / 2)] : 16.7;
      const p = q => devs.length ? devs[Math.min(devs.length - 1, Math.floor(devs.length * q))] : 0;
      return {
        frames: f.length,
        durationMs: +(f[f.length - 1].t - f[0].t).toFixed(1),
        devMean: +(devs.reduce((a, b) => a + b, 0) / devs.length).toFixed(2),
        devP50: +p(0.5).toFixed(2),
        devP95: +p(0.95).toFixed(2),
        devMax: +devs[devs.length - 1].toFixed(2),
        frameMedianMs: +median.toFixed(2),
        fps: +(1000 / median).toFixed(1),
        droppedFrames: deltas.filter(d => d > median * 2.5).length,
        mode,
      };
    },
    state() {
      return {
        label: badge.textContent,
        frameBorder: getComputedStyle(frame).borderTopColor,
        badgeBg: getComputedStyle(badge).backgroundColor,
        badgeColor: getComputedStyle(badge).color,
        rendered: { x: +rendered.x.toFixed(1), y: +rendered.y.toFixed(1) },
        target: { x: +target.x.toFixed(1), y: +target.y.toFixed(1) },
        mode,
        pointerEvents: host.style.pointerEvents,
      };
    },
  };
  window.__agentOverlay = api;

  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (!msg || msg.type !== 'agent-cursor') return;
    if (msg.mode) api.setMode(msg.mode);
    if (typeof msg.x === 'number' && typeof msg.y === 'number') api.move(msg.x, msg.y);
    if (msg.pressed === true) api.press();
    if (msg.pressed === false) api.release();
    if (msg.label) api.setLabel(msg.label);
    if (msg.op === 'startSample') api.startSample();
    if (msg.op === 'stopSample') { reply(api.stopSample()); return; }
    if (msg.op === 'state') { reply(api.state()); return; }
    reply({ ok: true });
  });
})();
