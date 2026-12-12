// `find` — resolve a name or role to refs, without snapshotting the whole page.
//
// Why this exists: on a page with 2400 nodes, page_snapshot returns hundreds of
// rows and the agent must read all of them to find one button. `find` answers the
// actual question ("where is the thing called X") in one call.
//
// The matching order is fixed and reported per result, because "why did it match
// this" is the difference between a usable tool and a guessing game. Runs in the
// page, so it must be self-contained (no imports, no closures).

export function findElements({ query = '', role = '', limit = 20, includeHidden = false, documentId = '' } = {}) {
  // `find` must work without a prior snapshot — that is the whole point of not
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

    // The `visually-hidden` idiom: a real but deliberately unusable box — 1×1,
    // clipped, or pushed off-screen. Those are the elements a person cannot see,
    // and they are what `includeHidden` exists for.
    if (r.width <= 1 || r.height <= 1) return false;
    if (cs.clip && cs.clip !== 'auto' && cs.clip !== 'rect(auto, auto, auto, auto)') return false;
    if (cs.clipPath && cs.clipPath !== 'none' && cs.clipPath.includes('inset(50%)')) return false;

    // Deliberately NOT an elementFromPoint hit test: an element below the fold is
    // perfectly visible and clickable (page_click scrolls to it), but there is no
    // point inside the viewport that hits it. Using elementFromPoint here marked
    // every off-screen button as hidden — measured on a page whose buttons sat at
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
 * "contentRoot is not defined" inside the page — which surfaced as
 * "Cannot read properties of null (reading 'text')" one layer up.
 */
export function pageText({ maxChars = 20000 } = {}) {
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

  const root = contentRoot();
  const clone = root ? root.cloneNode(true) : null;
  if (!clone) return { text: '', totalChars: 0, truncated: false };
  for (const junk of clone.querySelectorAll('script,style,noscript,svg,template,iframe')) junk.remove();
  // Form controls are replaced by their labels: a value must never be read, and
  // innerText of the original would not include it anyway — but the clone makes
  // that a property of the code rather than of innerText's behaviour.
  for (const control of clone.querySelectorAll('input,textarea,select')) {
    const label = control.getAttribute('aria-label') ?? control.getAttribute('placeholder') ?? '';
    control.replaceWith(document.createTextNode(label ? `[${label}]` : ''));
  }
  const full = (clone.innerText ?? clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
  const truncated = full.length > maxChars;
  return {
    text: truncated ? full.slice(0, maxChars) : full,
    totalChars: full.length,
    truncated,
    // Named so a caller can tell which region it read, and argue with it.
    region: root && root !== document.body ? root.tagName.toLowerCase() : 'body',
  };
}
