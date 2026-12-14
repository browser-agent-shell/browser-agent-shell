// DOM walker. Runs inside the page through chrome.scripting.executeScript, so it
// must be fully self-contained: no imports, no closures over module scope. That
// is also its main failure mode - a closure reference throws at injection time
// and the walker must throw, never silently return an empty page.
//
// Differences from a checker-style walker, each with a reason:
//   1. A hidden container is marked hidden but its subtree is still walked. One
//      wrapper with a failed visibility check must not erase the page (that is
//      hypothesis H1 for bug B3).
//   2. It reports diagnostics: node counts, what was skipped and why, and the
//      time taken. The next time a snapshot looks empty, the numbers are already
//      there instead of a guess.
//   3. Budget is time-based (1.5 s) as well as count-based, so a huge page
//      cannot lock the tab.
//   5. Depth limit is 90, not 15. Measured on canva.com: at 15 the walker found
//      45 interactive nodes; at 40 it found 444 against the page's own count of
//      476. At 40 it still reported truncatedReason "depth" on a live logged-in
//      Canva page (2026-12-13), so the default moved to 90 and `maxDepth` is now
//      exposed on the tool: an agent that sees "depth" can raise it instead of
//      guessing. See docs/b3-diagnosis.md.
//   4. Closed shadow roots are readable here: chrome.dom.openOrClosedShadowRoot
//      is available to the extension even when the page cannot see them.

export function snapshotPage({ budgetMs = 2500, maxNodes = 50000, maxDepth = 90, documentId = '', origin = '' } = {}) {
  const started = performance.now();
  const store = (globalThis.__agentShellRefs ??= {
    documentId: null,
    counter: 0,
    byRef: new Map(),
    byEl: new WeakMap(),
    seenRefs: new Set(),
  });
  if (store.documentId !== documentId) {
    store.documentId = documentId;
    store.counter = 0;
    store.byRef = new Map();
    store.byEl = new WeakMap();
    store.seenRefs = new Set();
  }

  const diag = {
    totalNodes: 0,
    visibleNodes: 0,
    interactive: 0,
    skipped: {
      notVisible: 0,
      ariaHidden: 0,
      shadowClosed: 0,
      displayNone: 0,
      zeroBox: 0,
      // Frames the walker could not enter. Reported rather than ignored: an agent
      // that cannot see a frame has to know it is missing, not guess.
      crossOriginFrames: 0,
    },
    sameOriginFrames: 0,
    // Elements with a real box that checkVisibility() calls invisible: recorded so
    // the disagreement is visible in every snapshot instead of being re-litigated.
    checkVisibilityDisagrees: 0,
    shadowRoots: { open: 0, closed: 0, unreadable: 0 },
    timedOut: false,
    // Truncation is reported explicitly. A walker that silently stops leaves the
    // agent believing it has seen the whole page, which is the most dangerous
    // kind of wrong: it looks like a complete answer.
    truncated: false,
    truncatedReason: null,
    // Counted before the walk stops, so `shown` vs `reached` says how much was
    // missed. `reached` is what the walker touched; `shown` is what the agent got.
    reached: 0,
    shown: 0,
    budgetMs,
    ms: 0,
    documentId,
    origin,
  };
  const outline = [];
  // Elements that appear in the outline as interactive. Used after the walk to
  // suppress the duplicate "text" rows that every ancestor container would
  // otherwise emit: a 24-level wrapper stack produced 24 rows all named after the
  // one button inside it, which is noise for the agent and pushes real content
  // out of the outline budget.
  const interactiveEls = [];
  const textCandidates = [];

  const INTERACTIVE = new Set([
    'a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'label',
    'option', 'dialog', 'form', 'video', 'audio',
  ]);
  const ROLES = new Set([
    'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'menu', 'menuitem',
    'tab', 'switch', 'slider', 'searchbox', 'listbox', 'option', 'treeitem',
  ]);

  function truncate(text, max = 120) {
    if (!text) return '';
    const one = String(text).replace(/\s+/g, ' ').trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }

  // Name and role come from the shared element model (dom-common.js), loaded into
  // this world by refs.inject before this function runs.
  const dom = globalThis.__casDom;
  if (!dom) throw new Error('element model not loaded');
  const accessibleName = (el) => dom.accessibleName(el);
  const roleOf = (el) => dom.roleOf(el);
  // Roles that may speak as text in the outline. Structural roles (list, table,
  // navigation) used to be plain "text" and still speak when they are the innermost
  // container of their text.
  const TEXT_ROLES = new Set([
    'heading', 'text', 'listitem', 'cell', 'columnheader', 'blockquote', 'code', 'img',
    'list', 'table', 'row', 'navigation', 'main', 'generic', 'progressbar',
  ]);

  /**
   * Whether this element is the *innermost* container of its text.
   *
   * Every ancestor of a paragraph also "contains" that paragraph's text, so
   * emitting all of them produced 24 duplicate rows for one heading during the
   * depth investigation. A container emits only if none of its element children
   * carry text of their own - the deepest one speaks for the subtree.
   */
  function emitsText(el) {
    for (const child of el.children) {
      if (!(child.textContent && child.textContent.trim())) continue;
      // A child that is part of the sentence (inline, not a control, not a field)
      // does not stop the parent from speaking: "Price: <b>$5</b> per month" is one
      // line, not "$5" alone.
      if (isInlinePhrase(child)) continue;
      return false;
    }
    return true;
  }

  function isInlinePhrase(el) {
    if (INTERACTIVE.has(el.tagName.toLowerCase()) || dom.isField(el)) return false;
    if (el.getAttribute?.('role') || el.hasAttribute?.('onclick')) return false;
    let display = '';
    try {
      display = (el.ownerDocument.defaultView ?? window).getComputedStyle(el).display;
    } catch {
      return false;
    }
    if (display !== 'inline' && display !== 'contents') return false;
    for (const c of el.children) if (!isInlinePhrase(c)) return false;
    return true;
  }


  // Facts only - the sensitive decision is made in the service worker by
  // sensitive.js, so the predicate has exactly one implementation to test.
  function formFacts(el) {
    const tag = el.tagName?.toLowerCase();
    if (!['input', 'textarea', 'select'].includes(tag) && !el.isContentEditable) return null;
    let webkitTextSecurity = null;
    let fontFamily = null;
    try {
      const cs = getComputedStyle(el);
      webkitTextSecurity = cs.getPropertyValue('-webkit-text-security') || null;
      fontFamily = cs.fontFamily || null;
    } catch {
      /* detached or cross-origin */
    }
    return {
      tag,
      type: el.getAttribute?.('type'),
      autocomplete: el.getAttribute?.('autocomplete'),
      name: el.getAttribute?.('name'),
      id: el.id || null,
      placeholder: el.getAttribute?.('placeholder'),
      ariaLabel: el.getAttribute?.('aria-label'),
      inputMode: el.getAttribute?.('inputmode'),
      // The visible label is often the only thing that says "CVV" or "Password".
      label: globalThis.__casDom.fieldLabel(el),
      contentEditable: el.isContentEditable || false,
      webkitTextSecurity,
      fontFamily,
      // Whether the field already has a value, never how long it is: length is a
      // side channel (a 6-digit OTP is a 6-character value) and the agent does not
      // need it.
      hasValue: typeof el.value === 'string' && el.value.length > 0,
    };
  }

  /**
   * The options a <select> offers, so an agent can choose one.
   *
   * Capped at 50 with a flag: a country picker with 250 options would push real page
   * content out of the outline budget, and the agent only needs to know that the list
   * is long and which ones are selected. Labels are page text and travel in the
   * untrusted envelope like every other name.
   */
  function selectOptions(el) {
    const all = [...el.options];
    const limit = 50;
    return {
      options: all.slice(0, limit).map((o) => ({
        value: o.value,
        label: truncate(o.label ?? o.textContent ?? '', 80),
        selected: o.selected,
        disabled: o.disabled,
      })),
      truncated: all.length > limit,
    };
  }

  // Frame offset, accumulated as the walk descends into same-origin iframes.
  //
  // Input.dispatchMouseEvent takes coordinates in the TOP frame's viewport, but
  // getBoundingClientRect() inside an iframe is relative to that iframe. Adding the
  // offsets here - once, as the walk passes through each frame - means every box
  // that leaves the walker is already in the coordinate system the click will use.
  // Doing it anywhere else (in the caller, per tool) is how "the cursor is in one
  // place and the click happens in another" happens.
  let frameOffset = { x: 0, y: 0 };

  function boxOf(el) {
    const r = el.getBoundingClientRect();
    return {
      x: +(r.x + frameOffset.x).toFixed(2),
      y: +(r.y + frameOffset.y).toFixed(2),
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
    };
  }

  /** Walk into an iframe's document, remembering its offset. */
  function walkFrame(frameEl, depth) {
    let doc = null;
    try {
      doc = frameEl.contentDocument;
    } catch {
      doc = null; // cross-origin
    }
    if (!doc || !doc.body) {
      diag.skipped.crossOriginFrames += 1;
      return;
    }
    const r = frameEl.getBoundingClientRect();
    const saved = frameOffset;
    frameOffset = {
      x: saved.x + r.x + frameEl.clientLeft,
      y: saved.y + r.y + frameEl.clientTop,
    };
    try {
      walk(doc.body, depth + 1);
    } finally {
      frameOffset = saved;
    }
  }

  /**
   * Visibility, decided by layout first.
   *
   * Measured on canva.com: checkVisibility({checkOpacity, checkVisibilityCSS})
   * says false for 64 interactive elements that have a real box on screen - it
   * treats content-visibility:auto containers as invisible. Trusting it first
   * marked most of that page "hidden". A zero-size box is the signal that does
   * hold up; checkVisibility is kept only as a secondary hint for opacity.
   */
  function visible(el) {
    let box = null;
    try {
      box = el.getBoundingClientRect();
    } catch {
      return { visible: false, reason: 'zeroBox', checkVisibility: null };
    }
    if (!box || box.width === 0 || box.height === 0) {
      return { visible: false, reason: 'zeroBox', checkVisibility: null };
    }
    let checkVisibility = null;
    try {
      if (el.checkVisibility) {
        checkVisibility = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }
    } catch {
      checkVisibility = null;
    }
    // checkVisibility was measured and then ignored: a link with visibility:hidden still got a
    // ref, because it has a box. Found on Wikipedia, where the collapsed left nav holds links
    // that are laid out but invisible - the agent was handed refs to things no click can reach,
    // and elementFromPoint correctly said something else was there.
    if (checkVisibility === false) {
      return { visible: false, reason: 'notVisible', checkVisibility };
    }
    return { visible: true, reason: null, checkVisibility };
  }

  function assignRef(el) {
    const existing = store.byEl.get(el);
    // Refs are never reused inside one document: a fresh snapshot hands out new
    // ones, so a stale handle cannot silently point at a different element.
    const ref = `e${++store.counter}`;
    store.byEl.set(el, ref);
    store.seenRefs.add(ref);
    store.byRef.set(ref, new WeakRef(el));
    return ref;
  }

  function markTruncated(reason) {
    if (!diag.truncated) {
      diag.truncated = true;
      diag.truncatedReason = reason;
    }
  }

  // One sequence for interactive and text rows alike, so the outline can be put
  // back in document order after the walk.
  let seq = 0;

  // `quiet`: an ancestor already spoke this subtree's text as one line.
  function walk(root, depth, quiet = false) {
    if (performance.now() - started > budgetMs) {
      diag.timedOut = true;
      markTruncated('time');
      return;
    }
    if (diag.totalNodes > maxNodes) {
      markTruncated('nodes');
      return;
    }
    if (depth > maxDepth) {
      markTruncated('depth');
      return;
    }
    const children = [];
    // slots: walk the assigned nodes, not the fallback content
    // Realm-safe checks: a node from a same-origin iframe belongs to that frame's
    // realm, so `node instanceof Element` is false even though it is an element.
    // Measured: an iframe's button was silently skipped for exactly this reason.
    const isSlot = root.nodeType === 1 && root.tagName === 'SLOT';
    if (isSlot) {
      const assigned = root.assignedNodes({ flatten: true });
      children.push(...(assigned.length ? assigned : [...root.children]));
    } else {
      children.push(...root.children);
    }

    for (const child of children) {
      // The node and time limits are hard limits: checked per child, not only on
      // entry, so one wide container cannot run past them.
      if (diag.truncated) return;
      if (diag.totalNodes > maxNodes) {
        markTruncated('nodes');
        return;
      }
      if ((diag.totalNodes & 63) === 0 && performance.now() - started > budgetMs) {
        diag.timedOut = true;
        markTruncated('time');
        return;
      }
      if (child.nodeType !== 1 || child.id === '__agent_shell_overlay') continue;
      diag.totalNodes += 1;
      diag.reached = diag.totalNodes;
      let spoke = false;

      if (child.getAttribute && child.getAttribute('aria-hidden') === 'true') {
        diag.skipped.ariaHidden += 1;
      }
      const vis = visible(child);
      if (vis.visible) diag.visibleNodes += 1;
      else diag.skipped[vis.reason] = (diag.skipped[vis.reason] ?? 0) + 1;

      const role = roleOf(child);
      const isInteractive =
        INTERACTIVE.has(child.tagName.toLowerCase()) ||
        ROLES.has(role) ||
        child.hasAttribute?.('onclick') ||
        child.getAttribute?.('tabindex') === '0';

      // An element with no box, or one CSS hides, cannot be clicked: a ref for it
      // sends the agent to (0,0). Measured on a real page: 14 refs reporting
      // 0x0 at (0,0), all of them the collapsed sidebar's buttons. They still go
      // in the outline - the agent should know they exist - but without a ref, and
      // flagged, so a click is impossible rather than wrong.
      const clickable = vis.visible && !(child.getAttribute?.('aria-disabled') === 'true');
      if (isInteractive) {
        diag.interactive += 1;
        if (!clickable) diag.skipped.notClickable = (diag.skipped.notClickable ?? 0) + 1;
        if (clickable) interactiveEls.push(child);
        const ref = clickable ? assignRef(child) : null;
        const facts = formFacts(child);
        const item = {
          ref,
          role,
          name: accessibleName(child),
          tag: child.tagName.toLowerCase(),
          box: boxOf(child),
          hidden: !vis.visible,
          disabled: Boolean(child.disabled || child.getAttribute?.('aria-disabled') === 'true'),
        };
        // UI state the agent needs to act correctly, not field content.
        if (child.type === 'checkbox' || child.type === 'radio') item.checked = Boolean(child.checked);
        else if (child.getAttribute?.('aria-checked')) item.checked = child.getAttribute('aria-checked') === 'true';
        if (child.getAttribute?.('aria-expanded')) item.expanded = child.getAttribute('aria-expanded') === 'true';
        if (facts) item.form = facts;
        if (child.tagName === 'A') item.href = truncate(child.getAttribute('href'), 200);
        // A select is only usable if the agent can see what it may choose. The options
        // themselves never get a ref: their popup is drawn by the browser, not in the
        // DOM, so page_click cannot reach them (measured: clicking one throws BAD_ARGS,
        // and ArrowDown+Enter leaves the value unchanged). page_select acts on the
        // select element itself, and needs this list to know the choices.
        if (child.tagName === 'SELECT') {
          const opts = selectOptions(child);
          item.options = opts.options;
          if (opts.truncated) item.optionsTruncated = true;
          item.multiple = Boolean(child.multiple);
        }
        item.order = seq++;
        outline.push(item);
      } else if (
        !quiet &&
        TEXT_ROLES.has(role) &&
        vis.visible &&
        emitsText(child)
      ) {
        const text = accessibleName(child);
        if (text) {
          textCandidates.push({
            ref: null,
            role,
            name: text,
            tag: child.tagName.toLowerCase(),
            box: boxOf(child),
            hidden: false,
            el: child,
            order: seq++,
          });
          spoke = true;
        }
      }

      // Same-origin iframes are walked as part of this frame, with their offset
      // folded into every box. Cross-origin frames are counted and skipped.
      if (child.tagName === 'IFRAME' || child.tagName === 'FRAME') {
        diag.sameOriginFrames += 1;
        walkFrame(child, depth);
      }

      // Open shadow root
      if (child.shadowRoot) {
        diag.shadowRoots.open += 1;
        walk(child.shadowRoot, depth + 1);
      } else {
        // Closed shadow root: the page cannot see it, the extension can. Any element
        // can host one, not only custom elements.
        const closed = dom.shadowOf(child);
        if (closed) {
          diag.shadowRoots.closed += 1;
          walk(closed, depth + 1);
        } else if (child.tagName.includes('-') && !chrome.dom?.openOrClosedShadowRoot) {
          diag.shadowRoots.unreadable += 1;
          diag.skipped.shadowClosed += 1;
        }
      }

      // A select's options are its data (listed on the combobox row), not rows of
      // their own: a 120-option select was 121 lines.
      if (child.tagName === 'SELECT' || child.tagName === 'DATALIST') continue;
      walk(child, depth + 1, quiet || spoke);
    }
  }

  try {
    walk(document.body ?? document.documentElement, 0);
  } catch (err) {
    // A walker that fails must say so; an empty outline would be indistinguishable
    // from an empty page, which is exactly bug B3.
    throw new Error(`walker failed: ${err && err.message ? err.message : String(err)}`);
  }

  // Suppress text rows whose text belongs to an interactive descendant: the
  // container is a wrapper, not content. Computed once, from the interactive set,
  // by marking every ancestor of every interactive node.
  const containsInteractive = new Set();
  for (const el of interactiveEls) {
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      containsInteractive.add(p);
    }
  }
  let suppressedTextRows = 0;
  const keptText = [];
  for (const row of textCandidates) {
    if (containsInteractive.has(row.el)) {
      suppressedTextRows += 1;
      continue;
    }
    delete row.el;
    keptText.push(row);
  }
  outline.push(...keptText);
  // Document order: interactive rows were pushed as found, text rows after the walk.
  outline.sort((a, b) => a.order - b.order);
  for (const row of outline) delete row.order;
  diag.suppressedTextRows = suppressedTextRows;
  diag.shown = outline.length;
  // `reached` is the number of DOM nodes the walk entered. A page that was cut
  // short shows `truncated: true`; `reached` is then a lower bound on what exists,
  // which is honest about the fact that we stopped before counting everything.
  diag.ms = +(performance.now() - started).toFixed(1);
  return {
    documentId,
    origin,
    url: location.href,
    title: document.title,
    outline,
    diagnostics: diag,
    interactiveCount: diag.interactive,
  };
}

/**
 * Resolve a ref to its element's box, or report it stale.
 * Self-contained for the same reason as snapshotPage.
 */
export function resolveRef({ ref, documentId = '' } = {}) {
  const store = globalThis.__agentShellRefs;
  if (!store || !store.byRef) return { stale: true, reason: 'no-snapshot' };
  if (documentId && store.documentId !== documentId) {
    return { stale: true, reason: 'document-changed', documentId: store.documentId };
  }
  const held = store.byRef.get(ref);
  // A ref the snapshot never issued is a different mistake from one whose element the page
  // has since let go, and the caller acts differently on each: "check the ref" versus "take
  // a new snapshot". Measured from a probe: asking for e999999 reported "collected", which
  // reads as though something had been there.
  if (!held) return { stale: true, reason: 'no-such-ref', known: [...store.byRef.keys()].length };
  const el = held.deref?.();
  if (!el) return { stale: true, reason: 'collected' };
  if (!el.isConnected) return { stale: true, reason: 'detached' };

  /**
   * Offset of the element's frame relative to the top frame, summed through every
   * frame element in the chain. An element 2 iframes deep needs both offsets, and
   * a nested frame is exactly where a single-offset shortcut would be wrong.
   */
  function offsetToTop(node) {
    let x = 0;
    let y = 0;
    let win = node.ownerDocument?.defaultView;
    while (win && win !== window) {
      let frameEl = null;
      try {
        frameEl = win.frameElement;
      } catch {
        frameEl = null; // cross-origin ancestor: cannot compute, report below
      }
      if (!frameEl) return null;
      const fr = frameEl.getBoundingClientRect();
      // Do not descend into the parent document's own scroll: getBoundingClientRect
      // of the frameElement is already in its document's viewport coordinates, and
      // adding up the chain reaches the top viewport, which is what CDP wants.
      x += fr.x + frameEl.clientLeft;
      y += fr.y + frameEl.clientTop;
      win = frameEl.ownerDocument?.defaultView;
    }
    return { x, y };
  }

  let frameOffset = offsetToTop(el);
  if (frameOffset === null) {
    return { stale: true, reason: 'cross-origin-frame' };
  }

  let r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { stale: true, reason: 'no-box' };

  // Scroll the element into view if it is not fully inside the viewport.
  //
  // Input.dispatchMouseEvent takes viewport coordinates, so a click at the centre
  // of an element below the fold lands on nothing - and it lands on nothing
  // *silently*, which is worse: the tool reports success. Measured headless (where
  // the window is small) as fields at y=531 in a 413px viewport with
  // elementFromPoint() returning null. Scrolling here keeps the contract "click
  // the element at this ref" true regardless of where the page happens to be
  // scrolled to.
  // "Outside" has to be judged against the viewport the rect was measured in -
  // the element's own frame. Comparing an iframe-local rect against the top
  // window's height is a category error, and it made a button 30 px inside a
  // 140 px-tall frame look like it was off-screen.
  const ownWindow = el.ownerDocument?.defaultView ?? window;
  let scrolled = false;
  // ...and against the top viewport too: a button visible inside its frame is still
  // off-screen when the frame itself sits below the fold (measured: a same-origin
  // iframe after a 1500 px spacer was never scrolled to, and the click was refused).
  const outsideTop =
    r.top + frameOffset.y < 0 ||
    r.left + frameOffset.x < 0 ||
    r.bottom + frameOffset.y > window.innerHeight ||
    r.right + frameOffset.x > window.innerWidth;
  const outside =
    outsideTop ||
    r.top < 0 ||
    r.left < 0 ||
    r.bottom > ownWindow.innerHeight ||
    r.right > ownWindow.innerWidth;
  if (outside) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      // An iframe cannot scroll itself into view: each ancestor frame element has
      // to be scrolled too, innermost outwards, or an element that is visible
      // inside its frame still sits below the top page's viewport.
      let win = el.ownerDocument?.defaultView;
      while (win && win !== window) {
        const frameEl = win.frameElement;
        if (!frameEl) break;
        frameEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        win = frameEl.ownerDocument?.defaultView;
      }
      r = el.getBoundingClientRect();
      // The frames moved, so the offset measured before the scroll is stale.
      frameOffset = offsetToTop(el) ?? frameOffset;
      scrolled = true;
    } catch {
      /* best effort: an element in a scroller that refuses to move is reported below */
    }
  }
  if (r.width === 0 && r.height === 0) return { stale: true, reason: 'no-box' };

  let webkitTextSecurity = null;
  let fontFamily = null;
  try {
    const cs = getComputedStyle(el);
    webkitTextSecurity = cs.getPropertyValue('-webkit-text-security') || null;
    fontFamily = cs.fontFamily || null;
  } catch {
    /* ignore */
  }

  // Everything below is in top-frame viewport coordinates, so inViewport is judged
  // against the top frame's viewport - which is what a click will use.
  const toTop = (v) => +(v + frameOffset.x).toFixed(2);
  const toTopY = (v) => +(v + frameOffset.y).toFixed(2);
  const topX = toTop(r.x);
  const topY = toTopY(r.y);

  // Click the part of the element a person could actually click.
  //
  // A geometric centre is wrong when the element is taller than the space left in
  // the viewport, or when its scroll container is already at its end so the element
  // stays half-clipped. Measured on a real page: the button sat at y=557.5 in a 557
  // px viewport, its centre at y=568 was below the fold, and the click landed on
  // nothing while the tool reported success. Clamping to the visible intersection
  // makes the click land on the element that was asked for.
  const visLeft = Math.max(0, topX);
  const visTop = Math.max(0, topY);
  const visRight = Math.min(window.innerWidth, topX + r.width);
  const visBottom = Math.min(window.innerHeight, topY + r.height);
  const visibleW = visRight - visLeft;
  const visibleH = visBottom - visTop;
  const hasVisibleArea = visibleW >= 1 && visibleH >= 1;
  const stillOutside = !hasVisibleArea;

  return {
    stale: false,
    ref,
    scrolled,
    // Reported so the caller can refuse instead of clicking blind: a click at a
    // coordinate outside the viewport does nothing and would otherwise look like
    // success.
    inViewport: !stillOutside,
    tag: el.tagName.toLowerCase(),
    role: globalThis.__casDom ? globalThis.__casDom.roleOf(el) : el.getAttribute('role') || el.tagName.toLowerCase(),
    name: globalThis.__casDom ? globalThis.__casDom.accessibleName(el) : (el.getAttribute('aria-label') || '').slice(0, 120),
    box: {
      x: topX,
      y: topY,
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
    },
    center: hasVisibleArea
      ? { x: +(visLeft + visibleW / 2).toFixed(2), y: +(visTop + visibleH / 2).toFixed(2) }
      : { x: toTop(r.x + r.width / 2), y: toTopY(r.y + r.height / 2) },
    visibleArea: { w: +Math.max(0, visibleW).toFixed(2), h: +Math.max(0, visibleH).toFixed(2) },
    form: {
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute?.('type'),
      autocomplete: el.getAttribute?.('autocomplete'),
      name: el.getAttribute?.('name'),
      id: el.id || null,
      placeholder: el.getAttribute?.('placeholder'),
      ariaLabel: el.getAttribute?.('aria-label'),
      inputMode: el.getAttribute?.('inputmode'),
      label: globalThis.__casDom.fieldLabel(el),
      contentEditable: Boolean(el.isContentEditable),
      webkitTextSecurity,
      fontFamily,
      hasValue: typeof el.value === 'string' && el.value.length > 0,
    },
    // The offset that was added, so a caller can explain a surprising coordinate.
    frameOffset,
  };
}

/** Invalidate every ref for this document (called on navigation). */
export function invalidateRefs() {
  const store = globalThis.__agentShellRefs;
  if (!store) return { cleared: 0 };
  const count = store.byRef?.size ?? 0;
  store.documentId = null;
  store.byRef = new Map();
  store.byEl = new WeakMap();
  store.seenRefs = new Set();
  store.counter = 0;
  return { cleared: count };
}

/**
 * Scroll and then report what actually moved.
 *
 * The bug this replaces: page_scroll returned ok:true while the page had not moved
 * a single pixel. `Input.dispatchMouseEvent` wheel events land on the element under
 * the pointer, and a page whose scroll container is a nested div ignores a wheel
 * aimed at the document. Measured on a real SPA: composer stayed at y=677 before
 * and after a 600 px wheel, and the tool said it succeeded.
 *
 * So: dispatch the wheel, then read scroll positions before and after, and answer
 * with evidence. If nothing moved, say so and try the nearest scrollable ancestor
 * of the point once. Never claim a scroll that did not happen.
 */
/**
 * Scroll, measured honestly.
 *
 * Two injections, because there is no honest single-injection version: the CDP wheel
 * is dispatched by the caller between them, so "before" has to be captured before
 * that dispatch. An earlier version dispatched the wheel inside this function and
 * then couldn't tell whether the movement came from the wheel or from its own
 * programmatic fallback - and reported `scrolled: true` for either.
 *
 *   scrollSnapshot()  → a token the caller passes back
 *   scrollApply(...)  → what actually moved, and by which mechanism
 */

/**
 * Capture scroll positions.
 *
 * Self-contained, like every injected function: executeScript serialises the
 * function and drops module scope, so a helper call throws "scrollState is not
 * defined" inside the page. That surfaced one layer up as
 * `verification-unavailable` - the tool reporting that it could not check, on every
 * page.
 */
export function scrollSnapshot() {
  return globalThis.__casDom.scrollState();
}

export async function scrollApply({ before, x, y, deltaX = 0, deltaY = 0 } = {}) {
  // Scroll state comes from the shared model (dom-common.js): real scroll containers
  // only, through shadow roots and same-origin frames.
  const snap = () => globalThis.__casDom.scrollState();

  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

  const requestedMagnitude = Math.max(Math.abs(deltaY), Math.abs(deltaX), 1);
  // A scroll only counts if a person would see it. Measured: a 500 px wheel moved a
  // real page by 8 px because a handler had consumed the rest - true, and useless to
  // report as success.
  //
  // 20 px, flat - not a proportion of the request. A proportion punishes an honest
  // partial scroll: a page with 100 px left that gives you 100 of the 400 you asked
  // for did move, visibly, and must not be reported as "did not scroll".
  const minimum = Math.min(20, requestedMagnitude);
  const meaningful = (dx, dy) => Math.abs(dy) >= minimum || Math.abs(dx) >= minimum;

  const compare = (from, to) => {
    const dx = to.docLeft - from.docLeft;
    const dy = to.docTop - from.docTop;
    if ((dx !== 0 || dy !== 0) && meaningful(dx, dy)) return { by: { x: dx, y: dy }, where: 'document' };
    for (const entry of from.scrollers) {
      const now = to.scrollers.find((s2) => s2.p === entry.p);
      if (!now) continue;
      const ex = now.left - entry.left;
      const ey = now.top - entry.top;
      if ((ex !== 0 || ey !== 0) && meaningful(ex, ey)) return { by: { x: ex, y: ey }, where: 'element' };
    }
    return null;
  };

  await frame();
  const baseline = before ?? snap();

  // 1. What did the wheel the caller dispatched actually achieve? A wheel scroll is
  //    applied over a few frames (smooth scrolling), so give it three to land.
  await frame();
  await frame();
  await frame();
  const afterWheel = snap();
  const fromWheel = compare(baseline, afterWheel);
  if (fromWheel) {
    return { scrolled: true, via: 'wheel', ...fromWheel, requested: { deltaX, deltaY }, minimumMeaningfulPx: +minimum.toFixed(1) };
  }

  // 2. Nothing visible from the wheel. Try the nearest scrollable ancestor, then the
  //    window, and say plainly that this was not a wheel.
  let scroller = null;
  try {
    scroller = globalThis.__casDom.scrollerAt(x, y);
  } catch {
    scroller = null;
  }

  // Two different situations, and they must not be conflated:
  //
  //   - a scrollable container was found: act on it, and only on it. Scrolling the
  //     document because that container is at its end moves something the caller did
  //     not point at, and it once made this report success at the end of a container.
  //   - nothing scrollable was found: the document is the only candidate there is.
  const fallbacks = scroller ? [scroller] : [window];

  for (const el of fallbacks) {
    if (el === window) window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    else el.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    await frame();
    const got = compare(afterWheel, snap());
    if (got) {
      return {
        scrolled: true,
        via: 'programmatic',
        ...got,
        scrollerTag: el === window ? 'window' : el.tagName.toLowerCase(),
        requested: { deltaX, deltaY },
        minimumMeaningfulPx: +minimum.toFixed(1),
      };
    }
  }

  // 3. Nothing moved enough to count. Say so, and say why.
  const final = snap();
  const creep = { x: final.docLeft - baseline.docLeft, y: final.docTop - baseline.docTop };
  const crept = creep.x !== 0 || creep.y !== 0;
  return {
    scrolled: false,
    by: crept ? creep : { x: 0, y: 0 },
    where: null,
    reason: crept ? 'movement-too-small' : 'page-did-not-move',
    minimumMeaningfulPx: +minimum.toFixed(1),
    requested: { deltaX, deltaY },
    hint: crept
      ? 'The page moved less than a person would notice; it may already be at the end.'
      : 'Nothing moved. The page may already be at the end, or it scrolls a container this point is not inside.',
  };
}

/**
 * Where a coordinate actually lands.
 *
 * Used by the overlay path so the cursor cannot sit somewhere no element exists.
 * Returns null when the point is outside the viewport or over nothing.
 */
/**
 * Report what has focus, and select its content in the page.
 *
 * This can only clear the DOM selection. Whether `Input.insertText` replaces that
 * selection is decided by the renderer, and a selection made from an isolated world
 * does not always reach it: measured on Wikipedia, the field kept its old value and the
 * new text was inserted at the caret. So the caller clears the field through the same
 * CDP session that will type into it, and this only reports what it found, so a failure
 * names the element instead of silently mangling the value.
 *
 * Self-contained, because executeScript drops module scope.
 */
/**
 * What actually has focus, and whether it belongs to the ref the agent named.
 *
 * Typing goes wherever focus is after the click, not to the element that was resolved.
 * Measured: a ref to <label for="pw"> passed the sensitive check (the label is not a
 * field), the click moved focus to the password input, and the text went into it. So the
 * check runs again on the element that will receive the keystrokes.
 *
 * Self-contained, because executeScript drops module scope.
 */
export function focusedField({ ref, expectText = null, replace = false } = {}) {
  // The deepest focused element: through open shadow roots and same-origin frames.
  let active = document.activeElement;
  for (let i = 0; i < 20 && active; i++) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    if (active.tagName === 'IFRAME' || active.tagName === 'FRAME') {
      let inner = null;
      try {
        inner = active.contentDocument?.activeElement ?? null;
      } catch {
        inner = null;
      }
      if (inner && inner !== active.contentDocument.body) {
        active = inner;
        continue;
      }
    }
    break;
  }
  if (!active || active === document.body || active === document.documentElement) {
    return { ok: false, reason: 'nothing-focused' };
  }

  const tag = active.tagName.toLowerCase();
  const editable = ['input', 'textarea'].includes(tag) || active.isContentEditable || active.getAttribute('role') === 'textbox';
  let webkitTextSecurity = null;
  let fontFamily = null;
  try {
    const cs = (active.ownerDocument?.defaultView ?? window).getComputedStyle(active);
    webkitTextSecurity = cs.getPropertyValue('-webkit-text-security') || null;
    fontFamily = cs.fontFamily || null;
  } catch {
    /* detached */
  }
  const facts = {
    tag,
    type: active.getAttribute('type'),
    autocomplete: active.getAttribute('autocomplete'),
    name: active.getAttribute('name'),
    id: active.id || null,
    placeholder: active.getAttribute('placeholder'),
    ariaLabel: active.getAttribute('aria-label'),
    inputMode: active.getAttribute('inputmode'),
    label: globalThis.__casDom ? globalThis.__casDom.fieldLabel(active) : null,
    contentEditable: Boolean(active.isContentEditable),
    webkitTextSecurity,
    fontFamily,
    hasValue: typeof active.value === 'string' && active.value.length > 0,
  };

  // Does the focused element belong to the ref? It may be the element itself, inside
  // it, the control of the label it names, or in the same editor (a rich-text editor
  // moves focus to an inner node it owns).
  const held = globalThis.__agentShellRefs?.byRef?.get(ref);
  const target = held?.deref?.() ?? null;
  const containsComposed = (outer, node) => {
    for (let n = node; n; ) {
      if (n === outer) return true;
      if (n.parentNode) n = n.parentNode;
      else if (n.host) n = n.host;
      else {
        let frame = null;
        try {
          frame = n.defaultView?.frameElement ?? null;
        } catch {
          frame = null;
        }
        n = frame;
      }
    }
    return false;
  };
  const editorRoot = (el) => {
    let root = null;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.isContentEditable) root = n;
    }
    return root;
  };
  let related = false;
  if (target) {
    related =
      containsComposed(target, active) ||
      (target.tagName === 'LABEL' && target.control === active) ||
      (editorRoot(active) !== null && editorRoot(active) === editorRoot(target));
  }

  let valueMatches = null;
  if (typeof expectText === 'string') {
    const current = typeof active.value === 'string' ? active.value : (active.textContent ?? '');
    valueMatches = replace ? current === expectText : current.includes(expectText);
  }

  return {
    ok: true,
    related,
    editable,
    facts,
    // A name for the error message: labels only, never the content.
    focused: { tag, name: (active.getAttribute('aria-label') || active.getAttribute('placeholder') || facts.label || '').slice(0, 80) },
    valueMatches,
  };
}

export function selectAllInFocus() {
  const el = document.activeElement;
  if (!el) return { ok: false, reason: 'nothing-focused' };

  const tag = el.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    try {
      el.select();
      return { ok: true, kind: 'input', length: el.value?.length ?? 0 };
    } catch (err) {
      return { ok: false, reason: String(err?.message ?? err) };
    }
  }

  if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return { ok: true, kind: 'contenteditable', length: range.toString().length };
  }

  return { ok: false, reason: 'not-editable', tag };
}

/**
 * Set the value of an input whose value cannot be typed into.
 *
 * date, time, month, week, datetime-local, color and range ignore Input.insertText:
 * measured, page_type into input[type=date] returned ok and left value at "". That is
 * the worst failure shape - the agent believes the field is filled - so these types
 * take this path instead, and the caller reads the result back rather than trusting it.
 *
 * The native setter is used rather than el.value = ... because React installs its own
 * value setter on the instance; going through the prototype descriptor updates the
 * real value and still lets the framework's own change handling see it.
 *
 * Self-contained, because executeScript drops module scope.
 */
export function setFormValue({ ref, documentId, value, clamp = false }) {
  const store = globalThis.__agentShellRefs;
  if (!store?.byRef) return { ok: false, reason: 'no-snapshot' };
  if (documentId && store.documentId !== documentId) return { ok: false, reason: 'document-changed' };
  const held = store.byRef.get(ref);
  const el = held?.deref?.();
  if (!el) return { ok: false, reason: 'stale-ref' };
  if (!el.isConnected) return { ok: false, reason: 'detached' };

  const proto = Object.getPrototypeOf(el);
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (!descriptor?.set) return { ok: false, reason: 'no-value-setter' };

  const before = el.value;
  let wanted = value;
  let clamped = false;
  if (clamp && el.type === 'range') {
    // A range input does its own clamping, but it does it silently - and it snaps to
    // the step grid as well, so the value that ends up there is not the value asked
    // for. Clamp here so the caller can say that it happened.
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, reason: 'not-a-number' };
    const lo = el.min === '' ? -Infinity : Number(el.min);
    const hi = el.max === '' ? Infinity : Number(el.max);
    const step = Number(el.step);
    let next = Math.min(hi, Math.max(lo, n));
    if (Number.isFinite(step) && step > 0 && Number.isFinite(lo)) {
      next = lo + Math.round((next - lo) / step) * step;
      next = Math.min(hi, next);
    }
    wanted = String(next);
    clamped = next !== n;
  }
  descriptor.set.call(el, wanted);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

  return {
    ok: true,
    before,
    wanted,
    clamped,
    value: el.value,
    // A value the input refuses (a date outside min/max) is sanitised to "" by the
    // platform, so the caller compares this with what it asked for.
    valid: el.validity ? el.validity.valid : null,
    min: el.getAttribute ? el.getAttribute('min') : null,
    max: el.getAttribute ? el.getAttribute('max') : null,
    step: el.getAttribute ? el.getAttribute('step') : null,
    type: (el.getAttribute ? el.getAttribute('type') : null) ?? el.type ?? null,
  };
}

/**
 * Choose an option in a native <select>.
 *
 * By value, by label, or by index - the three ways a person refers to one. Selecting a
 * blocked option is refused by name rather than skipped, because "it selected something
 * else" is indistinguishable from success at the call site.
 *
 * Self-contained, because executeScript drops module scope.
 */
export function selectOption({ ref, documentId, by, wanted, replace = true }) {
  const store = globalThis.__agentShellRefs;
  if (!store?.byRef) return { ok: false, reason: 'no-snapshot' };
  if (documentId && store.documentId !== documentId) return { ok: false, reason: 'document-changed' };
  const held = store.byRef.get(ref);
  const el = held?.deref?.();
  if (!el) return { ok: false, reason: 'stale-ref' };
  if (!el.isConnected) return { ok: false, reason: 'detached' };
  if (el.tagName?.toLowerCase() !== 'select') return { ok: false, reason: 'not-a-select', tag: el.tagName };
  if (el.disabled || el.closest?.('fieldset:disabled')) return { ok: false, reason: 'select-disabled' };

  const options = [...el.options];
  const offered = options.slice(0, 60).map((o) => ({
    value: o.value,
    label: o.label ?? o.textContent ?? '',
    disabled: o.disabled,
  }));

  const norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  let targets;
  if (by === 'values') {
    // Every value is checked before anything changes: a second value that does not
    // exist used to leave the first one selected and report a failure.
    const list = Array.isArray(wanted) ? wanted.map(String) : [String(wanted)];
    const missing = list.filter((v) => !options.some((o) => o.value === v));
    if (missing.length) return { ok: false, reason: 'no-such-option', by, wanted: missing, offered };
    if (!el.multiple && list.length > 1) return { ok: false, reason: 'not-multiple', offered };
    targets = options.filter((o) => list.includes(o.value));
  } else if (by === 'index') {
    const i = Number(wanted);
    if (!Number.isInteger(i) || i < 0 || i >= options.length) {
      return { ok: false, reason: 'no-such-index', index: i, count: options.length, offered };
    }
    targets = [options[i]];
  } else if (by === 'label') {
    const want = norm(wanted);
    targets = options.filter((o) => norm(o.label ?? o.textContent) === want);
    if (!targets.length) targets = options.filter((o) => norm(o.label ?? o.textContent).includes(want));
  } else {
    targets = options.filter((o) => o.value === String(wanted));
  }

  if (!targets.length) return { ok: false, reason: 'no-such-option', by, wanted, offered };

  const blocked = targets.find((o) => o.disabled || o.parentElement?.disabled);
  if (blocked) {
    return { ok: false, reason: 'option-disabled', by, wanted, offered };
  }
  if (targets.length > 1 && by === 'label') {
    // Two options share a label. Guessing which one is the wrong kind of quiet.
    return { ok: false, reason: 'ambiguous-label', by, wanted, offered };
  }

  if (!el.multiple && targets.length > 1) {
    return { ok: false, reason: 'not-multiple', offered };
  }

  // A single select always replaces; a multiple select replaces unless asked to add.
  if (!el.multiple || replace) {
    for (const o of options) o.selected = false;
  }
  for (const target of targets) target.selected = true;

  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

  return {
    ok: true,
    multiple: Boolean(el.multiple),
    values: [...el.selectedOptions].map((o) => o.value),
    labels: [...el.selectedOptions].map((o) => o.label ?? o.textContent),
    index: [...el.selectedOptions].map((o) => o.index),
    offered,
  };
}

/**
 * Find a point where a click would actually reach the element a ref names.
 *
 * Measured, and it changed the design twice:
 *
 *   1. page_click dispatched at a link's centre and reported that link, while another element
 *      drawn over it received the click - the report named the thing underneath. Sticky bars,
 *      cookie banners and stacked links all produce that.
 *   2. A strict "the centre must reach the target" rule then refused a real Wikipedia link
 *      whose centre sat under the site's header while the rest of it was perfectly clickable.
 *      A refusal that blocks a working click is its own kind of wrong.
 *
 * So: sample a few points inside the part of the element that is on screen, and take the first
 * one that reaches it. Refuse only when no sample does, and then name what is in the way at the
 * centre - which is now a fact rather than a guess.
 *
 * Self-contained, because executeScript drops module scope.
 */
export function hitTarget({ ref, documentId }) {
  const store = globalThis.__agentShellRefs;
  if (!store?.byRef) return { ok: false, reason: 'no-snapshot' };
  if (documentId && store.documentId !== documentId) return { ok: false, reason: 'document-changed' };
  const held = store.byRef.get(ref);
  if (!held) return { ok: false, reason: 'no-such-ref' };
  const target = held.deref?.();
  if (!target) return { ok: false, reason: 'collected' };
  if (!target.isConnected) return { ok: false, reason: 'detached' };

  // Shared element model (dom-common.js): names never carry typed text, and the hit
  // test goes through shadow roots instead of stopping at their host.
  const dom = globalThis.__casDom;
  if (!dom) return { ok: false, reason: 'element-model-not-loaded' };
  const describe = (el) => (el ? {
    tag: el.tagName ? el.tagName.toLowerCase() : null,
    name: dom.accessibleName(el, 80),
    id: el.id || null,
  } : null);

  // The element's own document, not the frame the script happens to be running in: an element
  // inside a same-origin iframe has a rect relative to that iframe, and elementFromPoint on the
  // top document answers with the iframe element itself. Measured: the iframe gate caught the
  // first version of this refusing an inner button because the parent page's <h1> was "on top".
  const doc = target.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  const rect = target.getBoundingClientRect();
  const vw = win.innerWidth;
  const vh = win.innerHeight;

  // The part of the element a person could actually see.
  const left = Math.max(rect.left, 0);
  const right = Math.min(rect.right, vw);
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, vh);
  if (right <= left || bottom <= top) {
    return { ok: false, reason: 'not-in-viewport', target: describe(target) };
  }

  const fractions = [
    [0.5, 0.5], [0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5], [0.25, 0.25], [0.75, 0.75],
  ];

  const sample = () => {
    const r = target.getBoundingClientRect();
    const l = Math.max(r.left, 0);
    const rr = Math.min(r.right, win.innerWidth);
    const t = Math.max(r.top, 0);
    const b = Math.min(r.bottom, win.innerHeight);
    if (rr <= l || b <= t) return { found: null, blocked: null, empty: true };
    let blocked = null;
    for (const [fx, fy] of fractions) {
      const x = l + (rr - l) * fx;
      const y = t + (b - t) * fy;
      const hit = dom.elementFromPointDeep(doc, x, y);
      if (!hit) continue;
      if (reaches(hit, target)) return { found: { x, y, hit: describe(hit) }, blocked, empty: false };
      if (!blocked) blocked = { x, y, hit: describe(hit) };
    }
    return { found: null, blocked, empty: false };
  };

  let outcome = sample();

  // Nothing reached it. The most common reason on a real page is position, not an overlay: after
  // scrollIntoView the element can sit right under a sticky header, so every point of it is
  // covered by that header and nothing else. Scrolling it to the middle of the viewport once
  // distinguishes "hidden behind something" from "parked under the sticky bar" - measured on
  // Wikipedia, where a perfectly clickable sidebar link was refused for exactly this.
  if (!outcome.found && !outcome.empty) {
    try {
      target.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* a detached or unusual element: keep the first measurement */
    }
    const second = sample();
    if (second.found) outcome = { ...second, scrolled: true };
  }

  // Coordinates leave in top-frame space, because that is what Input.dispatchMouseEvent takes.
  // Inside an iframe the sample is in the iframe's own viewport, so the chain of frame offsets is
  // added here - the same accumulation resolveRef does, and the same reason: one coordinate
  // system at the boundary, or the click lands somewhere the report never named.
  const toTop = (point) => {
    const offset = offsetToTop(target);
    if (!offset) return null;
    return { x: +(point.x + offset.x).toFixed(2), y: +(point.y + offset.y).toFixed(2) };
  };

  if (outcome.found) {
    const top = toTop(outcome.found);
    if (!top) return { ok: false, reason: 'cross-origin-frame', target: describe(target) };
    return { ok: true, x: top.x, y: top.y, reaches: true, hit: outcome.found.hit, scrolled: Boolean(outcome.scrolled) };
  }
  if (outcome.empty) return { ok: false, reason: 'not-in-viewport', target: describe(target) };

  const fallback = toTop(outcome.blocked ?? { x: left + (right - left) / 2, y: top + (bottom - top) / 2 });
  return {
    ok: true,
    x: fallback?.x ?? left,
    y: fallback?.y ?? top,
    reaches: false,
    hit: outcome.blocked?.hit ?? null,
    target: describe(target),
  };

  function offsetToTop(node) {
    let x = 0;
    let y = 0;
    let w = node.ownerDocument?.defaultView;
    while (w && w !== window) {
      let frameEl = null;
      try {
        frameEl = w.frameElement;
      } catch {
        frameEl = null;
      }
      if (!frameEl) return null;
      const fr = frameEl.getBoundingClientRect();
      x += fr.x + frameEl.clientLeft;
      y += fr.y + frameEl.clientTop;
      w = frameEl.ownerDocument?.defaultView;
    }
    return { x, y };
  }

  function reaches(candidate, node) {
    // Composed containment: a hit inside the target's shadow tree is the target.
    if (candidate === node || dom.containsComposed(node, candidate)) return true;
    // An ancestor receiving the point is the same control in practice: a padded wrapper can be
    // the topmost node while the click bubbles into it. Upward through shadow hosts too.
    let up = node.parentNode ?? null;
    for (let depth = 0; up && depth < 6; depth += 1) {
      if (up === candidate) return true;
      up = up.parentNode ?? up.host ?? null;
    }
    return false;
  }
}

export function hitTest({ x, y }) {
  if (!(x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight)) {
    return { hit: false, reason: 'outside-viewport' };
  }
  const dom = globalThis.__casDom;
  const el = dom ? dom.elementFromPointDeep(document, x, y) : document.elementFromPoint(x, y);
  if (!el) return { hit: false, reason: 'nothing-at-point' };
  const box = el.getBoundingClientRect();
  return {
    hit: true,
    tag: el.tagName.toLowerCase(),
    id: el.id || null,
    // Never textContent: under the cursor may be a field a person is typing into.
    name: dom ? dom.accessibleName(el, 80) : (el.getAttribute?.('aria-label') || '').slice(0, 80),
    // The control the point belongs to (a span inside a button is that button), so a
    // click by coordinates can be classified like a click by ref.
    control: (() => {
      if (!dom) return null;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement ?? n.getRootNode?.()?.host ?? null) {
        if (n.matches?.('button, input[type=submit], input[type=image], input[type=button], [role=button], a[href]')) {
          return { tag: n.tagName.toLowerCase(), role: dom.roleOf(n), name: dom.accessibleName(n, 80), type: n.getAttribute('type') };
        }
      }
      return null;
    })(),
    box: { x: +box.x.toFixed(1), y: +box.y.toFixed(1), w: +box.width.toFixed(1), h: +box.height.toFixed(1) },
  };
}
