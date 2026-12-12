// Agent overlay: closed shadow root, pointer-events none, never intercepts user input.
// Palette: whale blue — deep ocean blue, chosen to read as "agent" not as page UI.
(() => {
  if (window.__agentOverlayInstalled) return;
  window.__agentOverlayInstalled = true;

  // whale blue
  const WHALE = 'rgb(12 92 140)';        // #0C5C8C — primary stroke / badge fill
  const WHALE_DEEP = 'rgb(6 54 84)';     // #063654 — outline / text contrast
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
    .frame {
      position: fixed; inset: 0;
      border: 3px solid ${WHALE};
      box-shadow: inset 0 0 0 1px ${WHALE_SOFT}, inset 0 0 44px ${WHALE_GLOW};
      pointer-events: none; z-index: 2147483647;
      transition: opacity .18s ease;
    }
    .badge {
      position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
      font: 600 12px/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      color: #ffffff; background: ${WHALE};
      padding: 5px 12px; border-radius: 999px; white-space: nowrap;
      box-shadow: 0 2px 10px rgba(0,0,0,.28);
      pointer-events: none; z-index: 2147483647;
    }
    .cursor {
      position: fixed; left: 0; top: 0; width: 22px; height: 22px;
      margin: -2px 0 0 -2px;
      pointer-events: none; z-index: 2147483647;
      will-change: transform;
      filter: drop-shadow(0 1px 3px rgba(0,0,0,.45));
      transition: opacity .15s ease;
    }
    .ring {
      position: fixed; left: 0; top: 0; width: 34px; height: 34px;
      margin: -17px 0 0 -17px; border-radius: 50%;
      border: 2px solid ${WHALE};
      opacity: .55;
      pointer-events: none; z-index: 2147483646;
      will-change: transform, opacity, scale;
      transition: opacity .12s ease, scale .12s ease;
    }
    .ring[data-pressed="1"] { opacity: 1; scale: 0.72; }
  `;

  const frame = document.createElement('div');
  frame.className = 'frame';

  const badge = document.createElement('div');
  badge.className = 'badge';
  badge.textContent = 'Agent is controlling this tab';

  const ring = document.createElement('div');
  ring.className = 'ring';

  const cursor = document.createElement('div');
  cursor.className = 'cursor';
  cursor.innerHTML = `<svg viewBox="0 0 22 22" width="22" height="22">
      <path d="M2 2 L2 17.5 L6.4 13.6 L9.2 20 L12.1 18.7 L9.4 12.5 L15.3 12.2 Z"
            fill="${WHALE}" stroke="${WHALE_DEEP}" stroke-width="1.3" stroke-linejoin="round"/>
    </svg>`;

  root.append(style, frame, badge, ring, cursor);
  document.documentElement.appendChild(host);

  const api = {
    move(x, y) {
      cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      ring.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    },
    press() { ring.dataset.pressed = '1'; },
    release() { ring.dataset.pressed = '0'; },
    setLabel(text) { badge.textContent = text; },
    setColors({ stroke, glow } = {}) {
      if (stroke) frame.style.borderColor = stroke;
      if (glow) frame.style.boxShadow = `inset 0 0 0 1px ${glow}, inset 0 0 44px ${glow}`;
    },
    hide() { host.remove(); },
    host,
  };

  window.__agentOverlay = api;

  // Agent drives the overlay through a runtime message: the content script lives in an
  // ISOLATED world, so Runtime.evaluate from the background cannot touch this object.
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || msg.type !== 'agent-cursor') return;
    api.move(msg.x, msg.y);
    if (msg.pressed) api.press(); else api.release();
    if (msg.label) api.setLabel(msg.label);
    if (msg.opacity !== undefined) {
      frame.style.opacity = String(msg.opacity);
      cursor.style.opacity = String(msg.opacity);
    }
    // report what the user actually sees, so the caller can verify instead of assume
    reply({
      label: badge.textContent,
      frameBorder: frame.style.borderColor || getComputedStyle(frame).borderColor,
      badgeBg: getComputedStyle(badge).backgroundColor,
      badgeColor: getComputedStyle(badge).color,
      cursorTransform: cursor.style.transform,
      ringPressed: ring.dataset.pressed,
      lang: document.documentElement.lang || null,
    });
  });
})();
