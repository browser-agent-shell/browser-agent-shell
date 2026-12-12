// Agent overlay - content script (isolated world).
//
// The service worker drives this by message, never by Runtime.evaluate: the
// content script lives in an isolated world, so an evaluate from the background
// silently does nothing (that trap cost a debugging session during the probe).
// Every message answers with the state it produced, so the caller can verify
// instead of assuming.
//
// The stylesheet is injected as text fetched by the service worker, not as a
// <link>: a page with a strict style-src policy would otherwise be able to block
// the overlay and make an active agent look idle.
(() => {
  if (window.__agentShellOverlay) return;

  // Top frame draws the border and badge; a child frame draws only the cursor and
  // tooltip. Otherwise every iframe on the page gets its own whale-blue rectangle
  // and the page turns into a grid of frames - accurate, and useless.
  const isTopFrame = window.top === window;

  const host = document.createElement('div');
  host.id = '__agent_shell_overlay';
  host.setAttribute('aria-hidden', 'true');
  const root = host.attachShadow({ mode: 'closed' });

  const styleEl = document.createElement('style');

  // Everything that carries state lives in here. The host element is visible to
  // page scripts, so a page could rewrite its attributes or inline style; the
  // shadow tree cannot be reached at all (closed), and host tampering is detected
  // and reverted below.
  const rootEl = document.createElement('div');
  rootEl.className = 'root';
  rootEl.dataset.state = 'running';
  // Hidden until the worker says this tab is the agent's. The content script is
  // injected into every tab (it has to be, to be ready the instant the agent takes
  // one over), so the default has to be invisible: a badge claiming "Agent is
  // controlling this tab" on a tab the person opened themselves is a lie about who
  // is in control, and it was reported as one.
  rootEl.dataset.hidden = '1';

  const frame = document.createElement('div');
  frame.className = 'frame';

  // One tint that fades inward from the whole outline. A single rect, so there is
  // one shape and one blur rather than four fades meeting at the corners. See
  // overlay.css for why the previous two shapes were wrong.
  const veil = document.createElement('div');
  veil.className = 'veil';
  veil.innerHTML = `<svg width="100%" height="100%" aria-hidden="true" focusable="false">
      <rect x="0" y="0" width="100%" height="100%" rx="2" ry="2" />
    </svg>`;

  const badge = document.createElement('div');
  badge.className = 'badge';
  badge.textContent = 'Agent is controlling this tab';

  // The click ripple replaces the permanent dot. See overlay.css.
  const ripple = document.createElement('div');
  ripple.className = 'ripple';

  const tip = document.createElement('div');
  tip.className = 'tip';

  const cursor = document.createElement('div');
  cursor.className = 'cursor';
  cursor.innerHTML = `<svg viewBox="0 0 22 22" width="22" height="22" aria-hidden="true">
      <path d="M1.5 1.5 L1.5 17.2 L6.1 13.2 L9 19.9 L12 18.6 L9.2 12.1 L15.4 11.8 Z"
            fill="#0C5C8C" stroke="#063654" stroke-width="1.4" stroke-linejoin="round"/>
    </svg>`;

  rootEl.append(veil, frame, badge, ripple, cursor, tip);
  root.append(styleEl, rootEl);

  // The reset itself (`all: initial`) lives in the shadow CSS `:host` rule: a
  // page stylesheet can outrank `:host`, but a page cannot outrank an inline
  // declaration marked important, so only the properties that must survive are
  // enforced from JS.
  const HOST_STYLE = {
    position: 'fixed',
    inset: '0',
    margin: '0',
    'pointer-events': 'none',
    'z-index': '2147483647',
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    transform: 'none',
  };
  let tamperCount = 0;
  // Declared before the style watcher below can consult it. The content script is
  // injected into every tab, so the initial answer is "draw nothing".
  let visible = false;

  /**
   * The host's layout, which depends on whether anything should be drawn at all.
   *
   * A hidden overlay has to be hidden in the host, not only inside the shadow root:
   * with the root's contents set to display:none the host still laid out as a
   * full-viewport element, and a page - or a person reading the DOM - still found an
   * element sitting over every pixel of a tab the agent had nothing to do with.
   */
  function hostStyle() {
    return visible ? HOST_STYLE : { ...HOST_STYLE, display: 'none' };
  }

  /**
   * Write only what differs.
   *
   * A MutationObserver callback runs after the current task, so an `enforcing`
   * flag is already back to false by the time the observer sees our own write.
   * Comparing before writing is what actually stops the feedback loop: once the
   * host matches, this function stops producing mutations.
   */
  function enforceHostStyle() {
    const wanted = hostStyle();
    for (const [prop, value] of Object.entries(wanted)) {
      if (host.style.getPropertyValue(prop) !== value) host.style.setProperty(prop, value, 'important');
    }
    if (host.getAttribute('aria-hidden') !== 'true') host.setAttribute('aria-hidden', 'true');
  }
  enforceHostStyle();

  /** Re-assert the host if a page script edited it. */
  function watchHost() {
    const mo = new MutationObserver(() => {
      const wanted = hostStyle();
      const styleOk = Object.entries(wanted).every(
        ([prop, value]) => host.style.getPropertyValue(prop) === value,
      );
      const ariaOk = host.getAttribute('aria-hidden') === 'true';
      if (!styleOk || !ariaOk) {
        tamperCount += 1;
        enforceHostStyle();
      }
      if (!host.isConnected) mount();
    });
    mo.observe(host, {
      attributes: true,
      attributeFilter: ['style', 'aria-hidden', 'class', 'hidden', 'data-state', 'id'],
    });
  }
  watchHost();

  // Start at the middle of the viewport, not at (0,0).
  //
  // (0,0) is the corner of the browser chrome: there is no page content there, so a
  // cursor parked in it answers no question a person has. The centre is where the
  // eye already is, it is inside the page, and it is a sane origin to measure a
  // first move from. Measured from a screenshot: the cursor sat on the window
  // corner, looking like a rendering artifact.
  const startPoint = () => ({
    x: Math.round((window.innerWidth || 0) / 2),
    y: Math.round((window.innerHeight || 0) / 2),
  });
  let hasCommanded = false;
  const start = startPoint();
  const pos = { x: start.x, y: start.y };
  const target = { x: start.x, y: start.y };
  let mode = 'immediate';
  let rafId = 0;
  let anim = null;
  let lastMoveAt = 0;
  let mounted = Boolean(styleEl.textContent);

  // ── lease detection ──────────────────────────────────────────────────────
  // The agent's own events are recognised by the dispatch window: the worker
  // announces each dispatch, and anything arriving outside the window is the
  // user's. A pointermove with buttons === 0 while the agent holds the button
  // is the user's unconditionally - no CDP dispatch can produce it.
  const AGENT_WINDOW_MS = 80;
  let agentWindowUntil = 0;
  // An explicit action session, opened by the worker before a tool call and
  // closed after it. This replaces guessing from timing: a 50–80 ms window is
  // simply too short for a pointerdown that crosses service-worker → content
  // script IPC, and too long to be honest about. Inside a session, an event the
  // agent could have produced is the agent's; outside one, nothing is.
  let actionDepth = 0;
  // Visual "pressed" (the ripple fires) and "holding the mouse button down" are
  // different facts. Only the second one makes buttons: 0 a human signal, because
  // the agent's own moves during a drag always carry buttons: 1.
  let agentPressed = false;
  let agentHolding = false;
  // Where the agent last said it was pointing. An event at (nearly) this spot is
  // the agent's own, even if it arrives just outside the dispatch window - CDP
  // delivers the page event slightly after the command returns.
  const agentAt = { x: -1e6, y: -1e6 };
  const AGENT_POSITION_SLOP_PX = 4;
  // Whether a press from the agent has actually been delivered yet.
  //
  // This is what separates Chrome's press-time artefact from a real takeover. The
  // artefact - a pointermove with buttons: 0 at the OS cursor position - always
  // arrives *before* the agent's mousedown is delivered. A person's move during a
  // drag always arrives *after* it. Phase 04 measured the second fact
  // (buttons: 0 while the agent holds buttons: 1 is the user); this flag supplies
  // the ordering that makes the first fact usable. Neither needs a timer.
  let pressConfirmed = false;
  let active = false;
  let lastHumanReportAt = 0;
  const HUMAN_REPORT_MIN_GAP_MS = 60;

  function noteAgentDispatch() {
    agentWindowUntil = performance.now() + AGENT_WINDOW_MS;
  }

  function reportHuman(kind, ev) {
    const now = performance.now();
    if (now - lastHumanReportAt < HUMAN_REPORT_MIN_GAP_MS && kind === 'pointermove') {
      inputTally.throttled += 1;
      return;
    }
    lastHumanReportAt = now;
    inputTally.reported += 1;
    try {
      chrome.runtime.sendMessage(
        {
          type: 'human-input',
          kind,
          x: ev?.clientX ?? null,
          y: ev?.clientY ?? null,
          buttons: ev?.buttons ?? null,
          at: Date.now(),
          why: {
            agentAt: { x: agentAt.x, y: agentAt.y },
            pressConfirmed,
            agentHolding,
            actionDepth,
            inWindow: performance.now() <= agentWindowUntil,
          },
        },
        (res) => {
          if (chrome.runtime.lastError) {
            inputTally.sendFailed += 1;
            inputTally.lastError = String(chrome.runtime.lastError?.message ?? chrome.runtime.lastError).slice(0, 200);
          }
          else inputTally.lastReply = res ?? null;
        },
      );
    } catch {
      inputTally.sendFailed += 1;
    }
  }

  function nearAgent(ev) {
    return (
      Math.abs(ev.clientX - agentAt.x) <= AGENT_POSITION_SLOP_PX &&
      Math.abs(ev.clientY - agentAt.y) <= AGENT_POSITION_SLOP_PX
    );
  }

  function classify(ev, kind) {
    const inWindow = performance.now() <= agentWindowUntil;
    const inAction = actionDepth > 0;
    if (kind === 'pointermove') {
      // Coordinate comparison, not the time window. During a continuous drag the
      // window is open almost all the time, so a time-only rule would swallow
      // every human move - measured here, not theorised. The agent announces each
      // point before dispatching it, so an event at (nearly) that point is the
      // agent's and anything else is the user's, window or no window.
      if (nearAgent(ev)) return 'agent';
      if (agentHolding) {
        // Before the press is delivered: buttons: 0 here is Chrome's artefact, not
        // a person (measured: (815, 523) while the agent was clicking (270, 282),
        // and reading it as a takeover is what made the next action fail with
        // LEASE_LOST). After it: buttons: 0 is the measured human signal.
        return pressConfirmed && ev.buttons === 0 ? 'human' : 'agent';
      }
      return inAction || inWindow ? 'agent' : 'human';
    }
    if (kind === 'pointerdown' || kind === 'pointerup') {
      // Measured: isTrusted is true for both sources, so it cannot be used. Two
      // usable signals instead - the dispatch window, and the fact that a press
      // or release landing where the agent just said its cursor is belongs to the
      // agent. A drag's release happens hundreds of milliseconds after the press,
      // well outside any window, so the coordinate check is what makes drags work
      // without also swallowing the user's own clicks elsewhere on the page.
      const mine = inWindow || (inAction && nearAgent(ev));
      if (kind === 'pointerdown') pressConfirmed = mine;
      else pressConfirmed = false;
      return mine ? 'agent' : 'human';
    }
    // keydown / wheel / scroll: properties were measured and do not differ
    // (docs/stable-verification.md), so the declared action is the only signal.
    return inAction || inWindow ? 'agent' : 'human';
  }

  const events = [
    ['pointermove', true],
    ['pointerdown', true],
    ['pointerup', true],
    ['keydown', true],
    ['wheel', false],
  ];
  // Totals, so "why did my input not count" is answerable from the overlay itself
  // rather than by re-deriving the classifier from the outside.
  const inputTally = { human: 0, agent: 0, skippedInactive: 0, reported: 0, throttled: 0, sendFailed: 0, lastReply: null, lastError: null };

  for (const [type, capture] of events) {
    window.addEventListener(
      type,
      (ev) => {
        if (!active) {
          inputTally.skippedInactive += 1;
          return;
        }
        if (classify(ev, type) === 'human') {
          inputTally.human += 1;
          reportHuman(type, ev);
        } else {
          inputTally.agent += 1;
        }
      },
      { capture, passive: true },
    );
  }

  // ── rendering ────────────────────────────────────────────────────────────

  function paint() {
    rootEl.style.setProperty('--x', `${pos.x}px`);
    rootEl.style.setProperty('--y', `${pos.y}px`);
    if (tip.dataset.show === '1') positionTip();
  }

  // Glide state. `lastFrameAt` belongs to the render loop, not to the current
  // target: computing the frame delta from a per-target timestamp made every new
  // point reset the clock, so the gain collapsed to ~0 and the cursor trailed by
  // ~18 px instead of the ~7 px the curve implies.
  let lastFrameAt = 0;
  const GLIDE_GAIN = 0.55;
  const GLIDE_CAP_MS = 220;

  function easeTo(tx, ty) {
    const dist = Math.hypot(tx - pos.x, ty - pos.y);
    if (mode === 'immediate' || dist < 0.75 || document.hidden) {
      pos.x = tx;
      pos.y = ty;
      paint();
      return;
    }
    if (anim) {
      // A new target mid-flight: retarget without resetting the frame clock, and
      // give this leg its own cap.
      anim.tx = tx;
      anim.ty = ty;
      anim.startedAt = performance.now();
      return;
    }
    anim = { tx, ty, startedAt: performance.now() };
    if (rafId) return;
    const step = (now) => {
      rafId = 0;
      if (!anim) return;
      const dt = lastFrameAt ? Math.min(40, now - lastFrameAt) : 16.667;
      lastFrameAt = now;
      const k = 1 - Math.pow(1 - GLIDE_GAIN, dt / 16.667);
      pos.x += (anim.tx - pos.x) * k;
      pos.y += (anim.ty - pos.y) * k;
      const done =
        Math.hypot(anim.tx - pos.x, anim.ty - pos.y) < 0.4 || now - anim.startedAt > GLIDE_CAP_MS;
      if (done) {
        pos.x = anim.tx;
        pos.y = anim.ty;
        anim = null;
        lastFrameAt = 0;
      }
      paint();
      if (anim) rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  }

  const MODES = new Set(['glide', 'immediate']);

  function move(x, y, nextMode) {
    hasCommanded = true;
    agentAt.x = x;
    agentAt.y = y;
    // `Number.isFinite('glide')` is false - a string mode silently did nothing
    // until this was a type check.
    if (typeof nextMode === 'string' && MODES.has(nextMode)) mode = nextMode;
    target.x = x;
    target.y = y;
    // Idle > 2 s: jump instead of crawling across the screen.
    const now = performance.now();
    if (now - lastMoveAt > 2000 && mode === 'glide') {
      const keep = mode;
      mode = 'immediate';
      easeTo(x, y);
      mode = keep;
      lastMoveAt = now;
      return;
    }
    lastMoveAt = now;
    easeTo(x, y);
  }

  // ── sampling (G-Lag) ─────────────────────────────────────────────────────
  let sampling = null;

  function startSampling() {
    sampling = { frames: [], t0: performance.now(), targets: [] };
    const tick = (t) => {
      if (!sampling) return;
      sampling.frames.push({
        t,
        tx: target.x,
        ty: target.y,
        x: pos.x,
        y: pos.y,
      });
      sampling.raf = requestAnimationFrame(tick);
    };
    sampling.raf = requestAnimationFrame(tick);
  }

  function stopSampling() {
    if (!sampling) return null;
    cancelAnimationFrame(sampling.raf);
    const frames = sampling.frames;
    const devs = frames
      .map((f) => Math.hypot(f.x - f.tx, f.y - f.ty))
      .sort((a, b) => a - b);
    const gaps = frames.slice(1).map((f, i) => f.t - frames[i].t);
    const dropped = gaps.filter((g) => g > 25).length;
    const stats = {
      mode,
      frames: frames.length,
      devMean: devs.length ? +(devs.reduce((a, b) => a + b, 0) / devs.length).toFixed(3) : 0,
      devP50: devs.length ? +devs[Math.floor(devs.length * 0.5)].toFixed(3) : 0,
      devP95: devs.length ? +devs[Math.floor(devs.length * 0.95)].toFixed(3) : 0,
      devMax: devs.length ? +devs.at(-1).toFixed(3) : 0,
      droppedFrames: dropped,
      fps: frames.length > 1 ? +((frames.length - 1) / ((frames.at(-1).t - frames[0].t) / 1000)).toFixed(1) : 0,
      durationMs: +(performance.now() - sampling.t0).toFixed(1),
    };
    sampling = null;
    return stats;
  }

  // ── mounting ─────────────────────────────────────────────────────────────

  function parentNode() {
    return document.fullscreenElement ?? document.documentElement;
  }

  /** Show or hide every visual the agent draws. The only thing that gates it. */
  function setVisible(value) {
    const next = value === true;
    const changed = next !== visible;
    visible = next;
    rootEl.dataset.hidden = next ? '0' : '1';
    enforceHostStyle();
    if (!changed && next) return;
    if (!next) {
      // Nothing of the agent's stays behind: no cursor, no tooltip, no ripple, no
      // half-faded state from an action that was interrupted.
      hideAction();
      agentPressed = false;
      agentHolding = false;
      ripple.dataset.firing = '0';
      if (rippleTimer) {
        clearTimeout(rippleTimer);
        rippleTimer = 0;
      }
    }
  }

  function mount() {
    const parent = parentNode();
    if (!parent) return;
    if (host.parentNode !== parent) parent.appendChild(host);
    // Child frames hide their frame + badge but keep the cursor. Done with a
    // data attribute rather than by not creating the elements, so the state
    // machine stays identical in every frame.
    rootEl.dataset.frame = isTopFrame ? 'top' : 'child';
    enforceHostStyle();
    // Until the agent has actually commanded a position, keep the cursor in the
    // centre. A layout change (side panel opening) moves the centre, and a cursor
    // left at the old corner would look broken.
    if (!hasCommanded) {
      const p = startPoint();
      pos.x = p.x;
      pos.y = p.y;
      target.x = p.x;
      target.y = p.y;
      paint();
    }
  }

  /**
   * Apply the stylesheet.
   *
   * Uses a constructed stylesheet when available: `styleEl.textContent = css` left
   * the sheet unapplied for one task in a closed shadow root, so a probe taken in
   * that same task read `backgroundColor: transparent`. adoptedStyleSheets applies
   * synchronously, which makes "measure immediately after mounting" honest.
   */
  let sheet = null;
  try {
    if ('adoptedStyleSheets' in Document.prototype) {
      sheet = new CSSStyleSheet();
      root.adoptedStyleSheets = [sheet];
    }
  } catch {
    sheet = null;
  }

  function adoptCss(css) {
    if (!css) return;
    if (sheet) {
      if (sheet.cssText === css) return;
      sheet.replaceSync(css);
      styleEl.textContent = css; // kept as the `ready` signal and for inspection
    } else {
      if (styleEl.textContent === css) return;
      styleEl.textContent = css;
    }
    mounted = true;
  }

  function setState(state) {
    rootEl.dataset.state = state;
    if (state === 'paused' || state === 'disconnected') {
      agentPressed = false;
      agentHolding = false;
      // A tooltip that survives a pause claims the agent is still doing the thing.
      // Clearing the state, not just the opacity, keeps `measure()` honest.
      hideAction();
    }
  }

  function setLabel(text) {
    if (typeof text === 'string' && text !== badge.textContent) badge.textContent = text;
  }

  // ── action tooltip ───────────────────────────────────────────────────────
  // Shows the action currently being performed ("Click", "Type 12 chars",
  // "Scroll down"), attached to the cursor so the user can tell what the agent is
  // doing without reading the panel. Fades out on its own: a tooltip that stays
  // after the action is a lie about what is happening now.
  let tipTimer = 0;
  let tipText = '';
  const TIP_DEFAULT_MS = 1400;

  function positionTip() {
    // Read the current point rather than the message's: a flip decision made
    // against a stale position puts the bubble off-screen mid-drag.
    const marginX = 14;
    const marginY = 10;
    const width = tip.offsetWidth || 90;
    const height = tip.offsetHeight || 18;
    const flipX = pos.x + marginX + width > window.innerWidth;
    const flipY = pos.y + marginY + height > window.innerHeight;
    tip.dataset.flipX = flipX ? '1' : '0';
    tip.dataset.flipY = flipY ? '1' : '0';
  }

  function showAction(text, { ms = TIP_DEFAULT_MS } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      hideAction();
      return;
    }
    const clean = text.trim().slice(0, 80);
    if (clean !== tipText) {
      tip.textContent = clean;
      tipText = clean;
    }
    tip.dataset.show = '1';
    positionTip();
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      tipTimer = 0;
      tip.dataset.show = '0';
      tipText = '';
    }, Math.max(120, ms));
  }

  function hideAction() {
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = 0;
    tipText = '';
    tip.dataset.show = '0';
  }

  let rippleTimer = 0;

  /** Fire the ripple at the point being pressed. */
  function rippleAt(x, y) {
    ripple.style.setProperty('--x', `${x}px`);
    ripple.style.setProperty('--y', `${y}px`);
    // Restart the animation even when two presses land within one animation.
    ripple.dataset.firing = '0';
    void ripple.offsetWidth;
    ripple.dataset.firing = '1';
    if (rippleTimer) clearTimeout(rippleTimer);
    rippleTimer = setTimeout(() => {
      ripple.dataset.firing = '0';
      rippleTimer = 0;
    }, 470);
  }

  function press(value) {
    agentPressed = value;
    // The ripple is the press signal now; the arrow itself does not change shape.
    //
    // At `target`, not at `pos`: in glide mode `pos` is wherever the arrow happens
    // to be mid-flight, and firing there draws the press a fraction of a pixel away
    // from the point the click was commanded to. The ripple's whole job is to mark
    // where the press lands, so it has to be the commanded point.
    if (value) rippleAt(target.x, target.y);
  }

  function hold(value) {
    agentHolding = value;
    if (!value) pressConfirmed = false;
  }

  // Keep the overlay on top of fullscreen and re-insert it if a SPA rebuilds
  // documentElement under us.
  document.addEventListener('fullscreenchange', mount, true);

  // Keep the default position at the viewport's centre when the viewport changes,
  // until the agent has commanded a position of its own.
  //
  // The comment on `mount` said this already, but nothing listened. Measured on
  // Chrome 159: the window is taller for the first ~150 ms after a page opens (557
  // to 600 px on this machine), the content script injected during that window, and
  // the cursor stayed 8 px below the centre for the rest of the session. A test that
  // measures the centre later then fails on stable but passes on Chrome for Testing,
  // because the two settle at different times.
  const recentre = () => {
    if (hasCommanded) return;
    const p = startPoint();
    if (p.x === pos.x && p.y === pos.y) return;
    pos.x = p.x;
    pos.y = p.y;
    target.x = p.x;
    target.y = p.y;
    paint();
  };
  window.addEventListener('resize', recentre, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      anim = null;
    } else {
      move(target.x, target.y, 'immediate');
    }
  });
  const observer = new MutationObserver(() => {
    if (!host.isConnected) mount();
  });
  observer.observe(document.documentElement, { childList: true });

  function adoptCssGuard(css) {
    adoptCss(css);
    enforceHostStyle();
  }

  function measure() {
    // Force a style flush before reading computed styles. Measured: a probe taken
    // in the same task that adopted the stylesheet reported `badgeBg:
    // rgba(0,0,0,0)` while the next probe returned the real colour - the sheet had
    // been inserted but not yet applied to a closed shadow tree. Reading a layout
    // property flushes it.
    void rootEl.offsetHeight;
    void tip.offsetWidth;

    const box = (el) => {
      const r = el.getBoundingClientRect();
      return {
        x: +r.x.toFixed(3),
        y: +r.y.toFixed(3),
        w: +r.width.toFixed(3),
        h: +r.height.toFixed(3),
        cx: +(r.x + r.width / 2).toFixed(3),
        cy: +(r.y + r.height / 2).toFixed(3),
      };
    };
    const rippleBox = box(ripple);
    const cursorBox = box(cursor);
    const badgeStyle = getComputedStyle(badge);
    const frameStyle = getComputedStyle(frame);
    return {
      ready: mounted && Boolean(styleEl.textContent),
      state: rootEl.dataset.state ?? null,
      label: badge.textContent,
      mode,
      // Before the agent has commanded a position, the honest answer is the centre
      // of the viewport *now*, not the number cached when the overlay mounted.
      //
      // Chrome settles its window size a few hundred milliseconds after a page
      // opens: measured at 613, then 612, then 557 px on this machine. The cursor
      // tracks that through the resize listener, but a probe taken in the gap
      // reported the old centre while innerHeight had already changed, so the two
      // disagreed by 8 px. Reporting the live centre removes the gap rather than
      // hiding it in a test timeout. Once commanded, the cached value is the truth
      // and is what gets reported.
      position: hasCommanded
        ? { x: +pos.x.toFixed(3), y: +pos.y.toFixed(3) }
        : (() => {
            const p = startPoint();
            return { x: p.x, y: p.y };
          })(),
      target: { x: target.x, y: target.y },
      frameBox: box(frame),
      ripple: { ...rippleBox, firing: ripple.dataset.firing === '1' },
      cursor: cursorBox,
      // The ripple is centred on the reported point while it animates, so it is the
      // measurable anchor the dot used to be. After it fades, offset reads 0 because
      // the element is still centred there - scale does not move its centre.
      rippleOffset: { dx: +(rippleBox.cx - target.x).toFixed(3), dy: +(rippleBox.cy - target.y).toFixed(3) },
      cursorOrigin: { x: +(cursorBox.x - target.x).toFixed(3), y: +(cursorBox.y - target.y).toFixed(3) },
      hasDot: Boolean(rootEl.querySelector('.dot')),
      hasRing: Boolean(rootEl.querySelector('.ring')),
      tip: {
        text: tip.textContent,
        shown: tip.dataset.show === '1',
        flipX: tip.dataset.flipX === '1',
        flipY: tip.dataset.flipY === '1',
        box: box(tip),
      },
      keyframes: {
        frameBorder: frameStyle.borderTopColor,
        frameBorderWidth: frameStyle.borderTopWidth,
        frameBoxSizing: frameStyle.boxSizing,
        badgeBg: badgeStyle.backgroundColor,
        badgeColor: badgeStyle.color,
        badgeFont: badgeStyle.font,
      },
      host: {
        pointerEvents: getComputedStyle(host).pointerEvents,
        display: getComputedStyle(host).display,
        ariaHidden: host.getAttribute('aria-hidden'),
        shadowRoot: host.shadowRoot === null ? 'closed(null)' : 'open',
        connected: host.isConnected,
        parent: host.parentElement?.tagName ?? null,
        tamperCount,
      },
      visible,
      hidden: rootEl.dataset.hidden === '1',
      viewport: {
        w: window.innerWidth,
        h: window.innerHeight,
        dpr: window.devicePixelRatio,
        zoom: window.outerWidth / window.innerWidth,
        isTopFrame,
      },
      actionDepth,
      // Exposed because "why did the person's input not count" is only answerable
      // from the classifier's own inputs: active gates the listener, actionDepth and
      // agentHolding decide the outcome.
      active,
      inputTally,
      agentHolding,
      agentPressed,
      veil: {
        present: Boolean(rootEl.querySelector('.veil')),
        box: box(veil),
        // One shape: a single stroked rect with a blur, not a stack of gradients.
        shapes: rootEl.querySelectorAll('.veil rect').length,
        stroke: (() => {
          const rect = rootEl.querySelector('.veil rect');
          return rect ? getComputedStyle(rect).stroke : null;
        })(),
        blur: (() => {
          const rect = rootEl.querySelector('.veil rect');
          return rect ? getComputedStyle(rect).filter : null;
        })(),
        animation: getComputedStyle(veil).animationName,
        opacity: getComputedStyle(veil).opacity,
      },
      frameAnimation: getComputedStyle(frame).animationName,
      suppressed: rootEl.dataset.suppressed === '1',
      sampling: sampling
        ? { frames: sampling.frames.length, running: true }
        : null,
    };
  }

  const api = {
    move,
    press,
    setLabel,
    showAction,
    hideAction,
    setState,
    measure,
    startSampling,
    stopSampling,
    mount,
    adoptCss,
    setVisible,
    setActive(value) {
      active = Boolean(value);
      if (!active) {
        agentPressed = false;
        agentHolding = false;
      }
    },
    noteAgentDispatch,
    get element() {
      return host;
    },
  };
  window.__agentShellOverlay = api;

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'agent-cursor': {
        adoptCss(msg.css);
        active = true;
        // Receiving a cursor command is itself the proof that this tab is the
        // agent's: only the worker sends this message, and the worker only sends it
        // to the tab it resolved as the target. So the overlay may show itself here
        // without asking - otherwise a real action on a freshly loaded tab would
        // move an invisible cursor.
        setVisible(true);
        mount();
        noteAgentDispatch();
        if (typeof msg.pressed === 'boolean') press(msg.pressed);
        if (typeof msg.holding === 'boolean') hold(msg.holding);
        if (msg.state) setState(msg.state);
        if (msg.label) setLabel(msg.label);
        if (msg.action !== undefined) {
          if (msg.action === null) hideAction();
          else showAction(msg.action, { ms: msg.actionMs });
        }
        if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
          agentAt.x = msg.x;
          agentAt.y = msg.y;
          move(msg.x, msg.y, msg.mode === 'glide' || msg.mode === 'immediate' ? msg.mode : mode);
        }
        reply(measure());
        return true;
      }
      case 'agent-action': {
        // begin / end a declared action session
        adoptCss(msg.css);
        active = true;
        // Same reasoning as agent-cursor: an action session is opened only by the
        // worker, only on the tab it is driving.
        if (msg.op === 'begin') setVisible(true);
        if (msg.op === 'begin') actionDepth += 1;
        else if (msg.op === 'end') actionDepth = Math.max(0, actionDepth - 1);
        reply({ ok: true, actionDepth });
        return true;
      }
      case 'agent-window': {
        // Keyboard and wheel dispatches do not move the cursor; extend the
        // window so the agent's own key/wheel events are not read as the user's.
        adoptCss(msg.css);
        active = true;
        noteAgentDispatch();
        reply({ ok: true });
        return true;
      }
      case 'overlay-state': {
        adoptCss(msg.css);
        // The worker is the only authority on whether this tab is the agent's.
        // Absent a `visible` field, keep the current visibility rather than
        // guessing - an older worker must not make the overlay reappear.
        if (msg.visible !== undefined) setVisible(msg.visible === true);
        // Watching for human input is opt-in, per action. If a freshly loaded
        // page activated it, the user's first ordinary mouse move would look like
        // a takeover and the agent would refuse to work at all.
        active = msg.active === true;
        // "Not watching" is not a visual state. Red means the agent is gone, and
        // painting red because nothing is in flight yet would make an idle agent
        // look like a broken one.
        if (msg.state) setState(msg.state);
        if (msg.label) setLabel(msg.label);
        reply(measure());
        return true;
      }
      case 'overlay-capture': {
        // Hide for the duration of one screenshot, then put it back. No state is
        // touched: an action in flight keeps its cursor, its tooltip and its lease,
        // it is only not painted.
        rootEl.dataset.suppressed = msg.hidden === false ? '0' : '1';
        // Answer only after the compositor has had a chance to drop the paint.
        // Setting the attribute is not the same as the pixels being gone, and the
        // caller captures as soon as this reply lands - so a reply on the next
        // frame is the difference between "hidden" and "hidden most of the time".
        const state = rootEl.dataset.suppressed === '1';
        requestAnimationFrame(() => requestAnimationFrame(() => reply({ ok: true, suppressed: state })));
        return true;
      }
      case 'agent-probe': {
        reply(measure());
        return true;
      }
      case 'overlay-sample': {
        if (msg.op === 'start') {
          startSampling();
          reply({ ok: true, mode });
        } else {
          reply(stopSampling() ?? { ok: false });
        }
        return true;
      }
      case 'overlay-mount': {
        adoptCss(msg.css);
        active = true;
        setVisible(true);
        // A tab that loaded before the agent pointed at it starts out
        // "disconnected" (nothing was drawing). Mounting it is the worker saying
        // the agent is here now, so that stale state has to go - otherwise a live
        // cursor would be drawn in the red "agent is gone" colour.
        if (rootEl.dataset.state === 'disconnected') setState('running');
        mount();
        reply(measure());
        return true;
      }
      default:
        return;
    }
  });

  // Tell the worker we exist; it sends the stylesheet back.
  try {
    chrome.runtime.sendMessage({ type: 'overlay-ready' }, () => void chrome.runtime.lastError);
  } catch {
    /* ignore */
  }
})();
