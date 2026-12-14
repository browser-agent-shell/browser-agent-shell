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

  // Name and role from the shared element model (dom-common.js, loaded by refs.inject).
  const dom = globalThis.__casDom;
  if (!dom) return { error: 'element-model-not-loaded', results: [] };
  const name = (el) => dom.accessibleName(el, 300);
  const roleOf = (el) => dom.roleOf(el);

  // Candidates from the composed tree: light DOM, open and closed shadow roots and
  // same-origin iframes, each with its frame's offset so boxes are top-viewport
  // coordinates. A role search looks at every element, so role:"heading" finds h1-h6.
  const candidates = [];
  const offsets = new Map();
  dom.walkComposed(document.documentElement, (el, off) => {
    if (el.id === '__agent_shell_overlay') return true;
    if (el.matches(INTERACTIVE_SELECTOR) || (wantRole && roleOf(el) === wantRole)) {
      candidates.push(el);
      if (off.x || off.y) offsets.set(el, off);
    }
    return true;
  });

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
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

  // One result row. `form` carries the facts the worker's sensitive predicate needs;
  // the worker turns it into a `sensitive` flag and drops it.
  const row = ({ el, display: n, role: r }, matchedBy) => {
    const box = el.getBoundingClientRect();
    const off = offsets.get(el) ?? { x: 0, y: 0 };
    const tag = el.tagName.toLowerCase();
    const isField = ['input', 'textarea', 'select'].includes(tag) || el.isContentEditable;
    return {
      ref: store.byEl.get(el) ?? assignRef(el),
      role: r,
      name: n.slice(0, 120),
      matchedBy,
      box: { x: +(box.x + off.x).toFixed(2), y: +(box.y + off.y).toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) },
      ...(includeHidden && !visible(el) ? { hidden: true } : {}),
      ...(isField
        ? {
            form: {
              tag,
              type: el.getAttribute('type'),
              autocomplete: el.getAttribute('autocomplete'),
              name: el.getAttribute('name'),
              id: el.id || null,
              placeholder: el.getAttribute('placeholder'),
              ariaLabel: el.getAttribute('aria-label'),
              inputMode: el.getAttribute('inputmode'),
              label: dom.fieldLabel(el),
            },
          }
        : {}),
    };
  };

  if (!needle) {
    // Role-only search.
    return {
      results: all.slice(0, limit).map((c) => row(c, 'role')),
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
      results: hits.slice(0, limit).map((c) => row(c, tier)),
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
export function pageText({ maxChars = 20000, offset = 0, scope = 'main', budgetMs = 2500, expectHash = null } = {}) {
  const started = performance.now();

  function contentRoot() {
    // A page that names its main region is believed, at any length: a short order
    // confirmation is all main content. An <article> is the region only when it is
    // the only one; a feed of three articles is three, and reading the first lost
    // the other two.
    const main = document.querySelector('main, [role="main"]');
    if (main && (main.innerText ?? '').trim().length > 0) return main;
    const articles = document.querySelectorAll('article');
    if (articles.length === 1 && (articles[0].innerText ?? '').trim().length > 200) return articles[0];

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
  const counts = {
    crossOriginFrames: 0,
    sameOriginFrames: 0,
    openShadowRoots: 0,
    closedShadowRoots: 0,
    editableRegions: 0,
    editableChars: 0,
  };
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
    // A button-type input shows its value: that is its visible label, not data.
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes((el.type || '').toLowerCase())) {
      return `${el.value || (el.type === 'reset' ? 'Reset' : 'Submit')}`.trim();
    }
    const label = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? '';
    return label.trim();
  }

  function shadowOf(el) {
    if (el.shadowRoot) {
      counts.openShadowRoots += 1;
      return el.shadowRoot;
    }
    // A closed root: the page cannot see it, the extension's isolated world can.
    // Any element can host one, not only custom elements.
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
    // Text a person cannot see: fully transparent, or the visually-hidden pattern
    // (a 1px clipped box) used for screen-reader-only text.
    if (style && Number(style.opacity) === 0) return;
    if (style && style.position === 'absolute' && /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)|inset\(50%\)/.test(`${style.clip} ${style.clipPath}`)) return;

    // A field's value is the person's data: never read it, whatever kind of field.
    // The label stands in for it so the agent still knows a field is there. An
    // editable region is counted, so an empty-looking read is not mistaken for an
    // empty page (a document editor is mostly one editable region).
    if (CONTROLS.has(tag) || el.isContentEditable) {
      if (el.isContentEditable && !el.parentElement?.isContentEditable) {
        counts.editableRegions += 1;
        counts.editableChars += (el.textContent ?? '').length;
      }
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

  // FNV-1a: a cheap fingerprint, so two paged calls can tell whether the text
  // under them changed.
  const hashOf = (s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };

  const root = scope === 'body' ? document.body : contentRoot();

  // A read that ran out of time leaves a resume point: the root child it stopped at.
  // A call whose offset is exactly where that read ended continues from there instead
  // of walking the same first part again and timing out in the same place.
  const resume = globalThis.__casTextResume;
  const resuming =
    offset > 0 && resume && resume.href === location.href && resume.scope === scope && resume.offset === offset && resume.root === root;
  const base = resuming ? offset : 0;
  const host = root ? (shadowOf(root) ?? root) : null;
  let stoppedAt = null;
  if (root) {
    const kids = [...(host?.childNodes ?? [])];
    for (let i = resuming ? resume.child : 0; i < kids.length; i++) {
      const mark = items.length;
      walkNode(kids[i], true, false);
      if (timedOut) {
        // Drop the half-read child so the next call starts it cleanly; keep it only
        // when it is the first one, or no progress would ever be made.
        if (i > (resuming ? resume.child : 0)) {
          items.length = mark;
          stoppedAt = i;
        }
        break;
      }
    }
  }
  const full = root ? assemble() : '';
  globalThis.__casTextResume =
    stoppedAt !== null ? { href: location.href, scope, root, offset: base + full.length, child: stoppedAt, hash: null } : null;

  const start = resuming ? 0 : Math.max(0, Math.min(Math.floor(offset) || 0, full.length));
  const end = Math.min(full.length, start + maxChars);
  const more = end < full.length || stoppedAt !== null;
  const nextOffset = more ? base + end : null;
  const textHash = hashOf(resuming ? `${resume.hash ?? ''}${full}` : full);
  if (globalThis.__casTextResume) globalThis.__casTextResume.hash = textHash;
  const regionChars = full.length;
  const bodyChars = root && root !== document.body ? (document.body?.innerText ?? '').length : regionChars;
  return {
    text: full.slice(start, end),
    // Unknown while a timed-out read still has a resume point.
    totalChars: stoppedAt !== null ? null : base + full.length,
    offset: base + start,
    nextOffset,
    // True when there is more to read, or when the walk ran out of time and the
    // total itself is short. truncatedReason says which.
    truncated: more || timedOut,
    truncatedReason: timedOut ? 'time' : more ? 'maxChars' : null,
    // Named so a caller can tell which region it read, and argue with it.
    region: root && root !== document.body ? root.tagName.toLowerCase() : 'body',
    regionChars,
    bodyChars,
    ...(scope === 'main' && bodyChars > regionChars * 3 && bodyChars - regionChars > 500
      ? { note: `The main region holds ${regionChars} of the page's ${bodyChars} characters; scope "body" reads the rest.` }
      : {}),
    scope,
    url: location.href,
    textHash,
    // The hash the caller got last time: the text it paged through has changed when
    // this read's text (or, when resuming, the part already read) no longer matches.
    ...(expectHash ? { changed: resuming ? expectHash !== resume.hash : expectHash !== textHash } : {}),
    frames: { sameOrigin: counts.sameOriginFrames },
    shadowRoots: { open: counts.openShadowRoots, closed: counts.closedShadowRoots },
    // What could not be read is counted, so missing text is never mistaken for none.
    skipped: {
      crossOriginFrames: counts.crossOriginFrames,
      editableRegions: counts.editableRegions,
      editableChars: counts.editableChars,
    },
    ms: Math.round(performance.now() - started),
  };
}
