// `find` - resolve a name or role to refs, without snapshotting the whole page.
//
// Why this exists: on a page with 2400 nodes, page_snapshot returns hundreds of
// rows and the agent must read all of them to find one button. `find` answers the
// actual question ("where is the thing called X") in one call.
//
// The matching order is fixed and reported per result, because "why did it match
// this" is the difference between a usable tool and a guessing game. Runs in the
// page, so it must be self-contained (no imports, no closures).

export function findElements({ query = '', role = '', limit = 20, includeHidden = false, documentId = '' } = {}) {
  // `find` must work without a prior snapshot - that is the whole point of not
  // reading the whole page. The ref store is created here if it does not exist,
  // and shares the same map `page_click` resolves against, so a ref from `find` is
  // usable immediately.
  const store = (globalThis.__agentShellRefs ??= {
    documentId: documentId || null,
    counter: 0,
    byRef: new Map(),
    byEl: new WeakMap(),
    seenRefs: new Set(),
  });
  if (documentId && store.documentId && store.documentId !== documentId) {
    return { error: 'document-changed', results: [] };
  }
  if (documentId && !store.documentId) store.documentId = documentId;

  const needle = String(query ?? '').trim().toLowerCase();
  const wantRole = String(role ?? '').trim().toLowerCase();
  if (!needle && !wantRole) return { error: 'empty-query', results: [] };

  const INTERACTIVE_SELECTOR =
    'a[href],button,input,select,textarea,summary,label,[role],[tabindex],[onclick],[contenteditable="true"]';
  const candidates = document.querySelectorAll(INTERACTIVE_SELECTOR);

  function name(el) {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return aria.trim();
    const labelledBy = el.getAttribute?.('aria-labelledby');
    if (labelledBy) {
      const labelEl = document.getElementById(labelledBy.split(/\s+/)[0]);
      if (labelEl) return (labelEl.textContent ?? '').trim();
    }
    if (el.labels && el.labels.length) return (el.labels[0].textContent ?? '').trim();
    const attrs = ['alt', 'placeholder', 'title'];
    for (const a of attrs) {
      const v = el.getAttribute?.(a);
      if (v) return v.trim();
    }
    // Submit-like inputs use their value as the label; other inputs must not.
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes((el.type || '').toLowerCase())) {
      return String(el.value ?? '').trim();
    }
    return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function roleOf(el) {
    const explicit = el.getAttribute?.('role');
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    return tag;
  }

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;

    // The `visually-hidden` idiom: a real but deliberately unusable box - 1×1,
    // clipped, or pushed off-screen. Those are the elements a person cannot see,
    // and they are what `includeHidden` exists for.
    if (r.width <= 1 || r.height <= 1) return false;
    if (cs.clip && cs.clip !== 'auto' && cs.clip !== 'rect(auto, auto, auto, auto)') return false;
    if (cs.clipPath && cs.clipPath !== 'none' && cs.clipPath.includes('inset(50%)')) return false;

    // Deliberately NOT an elementFromPoint hit test: an element below the fold is
    // perfectly visible and clickable (page_click scrolls to it), but there is no
    // point inside the viewport that hits it. Using elementFromPoint here marked
    // every off-screen button as hidden - measured on a page whose buttons sat at
    // y=460 in a 413 px-tall test window.
    return true;
  }

  function assignRef(el) {
    const ref = `e${++store.counter}`;
    store.byEl.set(el, ref);
    store.byRef.set(ref, new WeakRef(el));
    store.seenRefs.add(ref);
    return ref;
  }

  // Search order: exact, then prefix, then contains, then attribute-only. The
  // first tier that produces any result wins, so a page with both "Save" and
  // "Save as draft" answers "Save" with the exact one.
  const tiers = [
    ['exact', (n) => n === needle],
    ['prefix', (n) => n.startsWith(needle)],
    ['contains', (n) => n.includes(needle)],
  ];

  const all = [];
  for (const el of candidates) {
    if (!includeHidden && !visible(el)) continue;
    const raw = name(el);
    const n = raw.toLowerCase();
    const r = roleOf(el);
    if (wantRole && r !== wantRole) continue;
    if (needle && !n) continue;
    // Matching is case-insensitive; the name the agent sees keeps its real case.
    // Lowercasing the display string made every result read as if the page were
    // shouting quietly: "press me" instead of "Press me".
    all.push({ el, name: n, display: raw, role: r });
  }

  if (!needle) {
    // Role-only search.
    return {
      results: all.slice(0, limit).map(({ el, display: n, role: r }) => {
        const box = el.getBoundingClientRect();
        return {
          ref: store.byEl.get(el) ?? assignRef(el),
          role: r,
          name: n.slice(0, 120),
          matchedBy: 'role',
          box: { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) },
        };
      }),
      matchedBy: 'role',
      total: all.length,
      returned: Math.min(all.length, limit),
    };
  }

  for (const [tier, test] of tiers) {
    const hits = all.filter((c) => test(c.name));
    if (!hits.length) continue;
    return {
      matchedBy: tier,
      total: hits.length,
      returned: Math.min(hits.length, limit),
      results: hits.slice(0, limit).map(({ el, display: n, role: r }) => {
        const box = el.getBoundingClientRect();
        return {
          ref: store.byEl.get(el) ?? assignRef(el),
          role: r,
          name: n.slice(0, 120),
          matchedBy: tier,
          box: { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) },
        };
      }),
    };
  }

  return { matchedBy: null, total: 0, returned: 0, results: [] };
}

/**
 * Readable page text, without field values.
 *
 * Self-contained on purpose: this is injected into the page by
 * chrome.scripting.executeScript, which serialises the function and drops every
 * reference to module scope. A call to a module-level helper throws
 * "contentRoot is not defined" inside the page - which surfaced as
 * "Cannot read properties of null (reading 'text')" one layer up.
 *
 * The text is built by walking the live DOM, not by reading innerText:
 *  - innerText of a detached clone behaves like textContent: it returns text the
 *    person cannot see (display:none, visibility:hidden) and loses every line
 *    break, so paragraphs, list items and table cells run together.
 *  - innerText of the live element is worse for safety: it returns what was typed
 *    into a contenteditable and every option of a select.
 *  - Neither enters shadow roots or same-origin iframes.
 * The walk follows the same rules innerText does for layout (block breaks, two
 * breaks around <p>, tabs between cells, <br>), skips what is not rendered, and
 * replaces every form control with its label.
 */
export function pageText({ maxChars = 20000, offset = 0, scope = 'main', budgetMs = 2500 } = {}) {
  const started = performance.now();

  function contentRoot() {
    const explicit = document.querySelector('main, [role="main"], article');
    if (explicit && (explicit.innerText ?? '').trim().length > 200) return explicit;

    let best = document.body;
    let bestScore = 0;
    for (const el of document.body?.querySelectorAll('div,section,main,article') ?? []) {
      const text = el.innerText ?? '';
      if (text.length < 200) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 200 || box.height < 150) continue;
      const linkText = [...el.querySelectorAll('a')].reduce((n, a) => n + (a.innerText ?? '').length, 0);
      const score = text.length - linkText * 1.5 - el.querySelectorAll('nav,aside,header,footer').length * 400;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'HEAD', 'TITLE', 'META', 'LINK']);
  const CONTROLS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const counts = { crossOriginFrames: 0, sameOriginFrames: 0, openShadowRoots: 0, closedShadowRoots: 0 };
  let visited = 0;
  let timedOut = false;

  // Items are strings (text) or numbers (required line breaks). Consecutive
  // breaks collapse to the largest, as innerText's "required line break count".
  const items = [];
  const text = (s, pre) => items.push({ s, pre });
  const brk = (n) => items.push(n);

  function styleOf(el) {
    const view = el.ownerDocument?.defaultView ?? window;
    try {
      return view.getComputedStyle(el);
    } catch {
      return null;
    }
  }

  function labelOf(el) {
    const label = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? '';
    return label.trim();
  }

  function shadowOf(el) {
    if (el.shadowRoot) {
      counts.openShadowRoots += 1;
      return el.shadowRoot;
    }
    if (!el.tagName.includes('-')) return null;
    // A closed root: the page cannot see it, the extension's isolated world can.
    let closed = null;
    try {
      closed = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? null;
    } catch {
      closed = null;
    }
    if (closed) counts.closedShadowRoots += 1;
    return closed;
  }

  function walkChildren(parent, visible, pre) {
    for (const child of parent.childNodes) {
      if (timedOut) return;
      walkNode(child, visible, pre);
    }
  }

  function walkNode(node, visible, pre) {
    if (++visited % 500 === 0 && performance.now() - started > budgetMs) {
      timedOut = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (visible && node.nodeValue) text(node.nodeValue, pre);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;

    const style = styleOf(el);
    const display = style?.display ?? 'inline';
    if (display === 'none') return;

    // A field's value is the person's data: never read it, whatever kind of field.
    // The label stands in for it so the agent still knows a field is there.
    if (CONTROLS.has(tag) || el.isContentEditable) {
      const label = labelOf(el);
      if (label) text(` [${label}] `, false);
      return;
    }

    if (tag === 'BR') {
      text('\n', true);
      return;
    }

    // visibility is inherited and a child can turn it back on, so it hides only
    // this element's own text nodes, never its subtree.
    const isVisible = style ? style.visibility === 'visible' : visible;
    const ws = style?.whiteSpace ?? (pre ? 'pre' : 'normal');
    const isPre = /^pre|break-spaces/.test(ws) || (style?.whiteSpaceCollapse ?? '').startsWith('preserve');

    const isBlock = !(display.startsWith('inline') || display === 'contents' || display.startsWith('ruby') || display === 'table-cell');
    const isRow = display === 'table-row';
    const breaks = tag === 'P' ? 2 : isBlock || isRow ? 1 : 0;
    if (breaks) brk(breaks);

    if (tag === 'IFRAME' || tag === 'FRAME') {
      let doc = null;
      try {
        doc = el.contentDocument;
      } catch {
        doc = null;
      }
      if (doc?.body) {
        counts.sameOriginFrames += 1;
        walkNode(doc.body, true, false);
      } else {
        counts.crossOriginFrames += 1;
      }
    } else if (tag === 'SLOT') {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length) for (const n of assigned) walkNode(n, isVisible, isPre);
      else walkChildren(el, isVisible, isPre);
    } else if (tag === 'DETAILS' && !el.open) {
      // A closed <details> renders only its summary.
      const summary = [...el.children].find((c) => c.tagName === 'SUMMARY');
      if (summary) walkNode(summary, isVisible, isPre);
    } else if (style?.contentVisibility === 'hidden') {
      // Rendered box, unrendered contents.
    } else {
      const shadow = shadowOf(el);
      walkChildren(shadow ?? el, isVisible, isPre);
    }

    if (display === 'table-cell' && el.nextElementSibling) text('\t', true);
    if (breaks) brk(breaks);
  }

  function assemble() {
    const out = [];
    let pending = 0; // breaks waiting to be written
    let atLineStart = true;
    const trimEnd = () => {
      const last = out.length - 1;
      if (last >= 0 && !out[last].pre) out[last].s = out[last].s.replace(/ +$/, '');
    };
    for (const item of items) {
      if (typeof item === 'number') {
        pending = Math.max(pending, item);
        continue;
      }
      let s = item.pre ? item.s : item.s.replace(/[ \t\n\r\f]+/g, ' ');
      if (!item.pre) {
        // Collapsible space at the start of a line, or after a space, is dropped -
        // before any pending break is written, so whitespace between two blocks
        // cannot turn into an extra blank line.
        const lineStart = pending > 0 || atLineStart;
        if (lineStart || (out.length && / $/.test(out[out.length - 1].s))) s = s.replace(/^ +/, '');
      }
      if (!s) continue;
      if (pending) {
        if (out.length) {
          trimEnd();
          out.push({ s: '\n'.repeat(pending), pre: true });
        }
        pending = 0;
      }
      out.push({ s, pre: item.pre });
      atLineStart = item.pre && s.endsWith('\n');
    }
    trimEnd();
    return out.map((o) => o.s).join('').replace(/\n{3,}/g, '\n\n').trim();
  }

  const root = scope === 'body' ? document.body : contentRoot();
  if (root) walkNode(root, true, false);
  const full = root ? assemble() : '';

  const start = Math.max(0, Math.min(Math.floor(offset) || 0, full.length));
  const end = Math.min(full.length, start + maxChars);
  const nextOffset = end < full.length ? end : null;
  return {
    text: full.slice(start, end),
    totalChars: full.length,
    offset: start,
    nextOffset,
    // True when there is more to read, or when the walk ran out of time and the
    // total itself is short. truncatedReason says which.
    truncated: nextOffset !== null || timedOut,
    truncatedReason: timedOut ? 'time' : nextOffset !== null ? 'maxChars' : null,
    // Named so a caller can tell which region it read, and argue with it.
    region: root && root !== document.body ? root.tagName.toLowerCase() : 'body',
    scope,
    frames: { sameOrigin: counts.sameOriginFrames },
    shadowRoots: { open: counts.openShadowRoots, closed: counts.closedShadowRoots },
    // What could not be read is counted, so missing text is never mistaken for none.
    skipped: { crossOriginFrames: counts.crossOriginFrames },
    ms: Math.round(performance.now() - started),
  };
}
