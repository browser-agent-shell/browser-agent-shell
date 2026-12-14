// One model of a DOM element, shared by every function the worker injects.
//
// Injected functions have no module scope (executeScript serialises the function
// alone), so a helper they share cannot be imported. Each used to carry its own copy
// of "what is this element called" and "what is its role", and the copies drifted:
// three of four read textContent, so what a person typed into an editable region came
// back as the element's name; find had no implicit roles, so role:"heading" found
// nothing; the hit test stopped at shadow hosts.
//
// This file is a classic script, loaded into the extension's isolated world by
// refs.inject before each injected function, and defines globalThis.__casDom there.
// The isolated world is per extension and per frame, so the page cannot read or
// replace it. Loading it twice is a no-op.

(() => {
  const VERSION = 3;
  if (globalThis.__casDom?.version === VERSION) return;

  // Elements whose content is what a person entered, never a label.
  const FIELD_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'OPTION', 'OPTGROUP', 'DATALIST']);

  function truncate(text, max = 120) {
    if (!text) return '';
    const one = String(text).replace(/\s+/g, ' ').trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }

  /** A field whose content is user data: inputs, textareas, selects, editable regions. */
  function isField(el) {
    return Boolean(el && el.nodeType === 1 && (FIELD_TAGS.has(el.tagName) || el.isContentEditable));
  }

  /**
   * Text of a subtree, skipping anything a person types into. textContent would
   * include an editable region's text and a textarea's initial content.
   */
  function textOf(node, max = 2000) {
    let out = '';
    const visit = (n) => {
      if (out.length > max) return;
      if (n.nodeType === 3) {
        out += n.data;
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.nodeType === 1) {
        if (SKIP_TEXT_TAGS.has(n.tagName) || isField(n)) {
          // A submit button's value is its label.
          if (n.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes((n.type || '').toLowerCase())) {
            out += ` ${n.value || ''} `;
          }
          return;
        }
        if (n.tagName === 'BR') out += ' ';
      }
      for (const c of n.childNodes) visit(c);
    };
    visit(node);
    return out;
  }

  function idsText(el, attr) {
    const ids = (el.getAttribute?.(attr) || '').split(/\s+/).filter(Boolean);
    const doc = el.getRootNode?.() ?? el.ownerDocument;
    return ids
      .map((id) => (doc.getElementById?.(id) ?? el.ownerDocument.getElementById(id)))
      .filter(Boolean)
      .map((n) => textOf(n))
      .join(' ');
  }

  /**
   * The text that labels a field: its <label>s, aria-labelledby and
   * aria-describedby. Used by the sensitive-field check, where the visible label is
   * often the only thing that says "CVV" or "Password".
   */
  function fieldLabel(el) {
    const parts = [...(el.labels ?? [])].map((l) => textOf(l));
    parts.push(idsText(el, 'aria-labelledby'), idsText(el, 'aria-describedby'));
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 120) || null;
  }

  /**
   * The element's name, in accessible-name order. Never the value or the typed
   * content of a field: a filled password, an autofilled card number or a draft
   * message would otherwise be handed to the agent as a label.
   */
  function accessibleName(el, max = 120) {
    if (!el || el.nodeType !== 1) return '';
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return truncate(aria, max);
    const labelledBy = idsText(el, 'aria-labelledby');
    if (labelledBy.trim()) return truncate(labelledBy, max);
    if (el.labels && el.labels.length) {
      const text = [...el.labels].map((l) => textOf(l)).join(' ');
      if (text.trim()) return truncate(text, max);
    }
    const tag = el.tagName;
    if (tag === 'INPUT' && ['submit', 'button', 'reset'].includes((el.type || '').toLowerCase())) {
      return truncate(el.value || (el.type === 'reset' ? 'Reset' : 'Submit'), max);
    }
    for (const attr of ['alt', 'placeholder']) {
      const v = el.getAttribute(attr);
      if (v && v.trim()) return truncate(v, max);
    }
    if (!isField(el)) {
      const text = textOf(el, max * 4);
      if (text.trim()) return truncate(text, max);
    }
    const title = el.getAttribute('title');
    return title ? truncate(title, max) : '';
  }

  /**
   * Role: explicit, then the HTML-AAM implicit role. Elements with no role of their
   * own are 'text' (the snapshot decides which of them speak).
   */
  function roleOf(el) {
    const explicit = el.getAttribute?.('role');
    if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0].toLowerCase();
    const tag = el.tagName.toLowerCase();
    // An editable region is a text field even when nobody labelled it.
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    switch (tag) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : 'generic';
      case 'button':
        return 'button';
      case 'input': {
        const t = (el.type || 'text').toLowerCase();
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        if (t === 'checkbox' || t === 'radio') return t;
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
        if (t === 'hidden') return 'none';
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      }
      case 'textarea':
        return 'textbox';
      case 'select':
        return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'option':
        return 'option';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'img':
        return el.getAttribute('alt') === '' ? 'presentation' : 'img';
      case 'iframe':
      case 'frame':
        return 'frame';
      case 'li':
        return 'listitem';
      case 'ul':
      case 'ol':
        return 'list';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
        return 'cell';
      case 'th':
        return 'columnheader';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'dialog':
        return 'dialog';
      case 'summary':
        return 'button';
      case 'progress':
        return 'progressbar';
      case 'code':
      case 'pre':
        return 'code';
      case 'blockquote':
        return 'blockquote';
      default:
        return 'text';
    }
  }

  /** The shadow root of a host, open or closed (the isolated world can read closed ones). */
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    try {
      return chrome.dom?.openOrClosedShadowRoot?.(el) ?? null;
    } catch {
      return null;
    }
  }

  /** contentDocument of a same-origin frame, or null. */
  function frameDoc(el) {
    try {
      return el.contentDocument ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Every element under `root` in composed order: light DOM, open and closed shadow
   * roots, and same-origin iframes. `visit(el, frameOffset)` returns false to stop.
   * frameOffset is the element's frame position in top-viewport coordinates.
   */
  function walkComposed(root, visit, { offset = { x: 0, y: 0 }, maxNodes = 50000 } = {}) {
    let count = 0;
    let stopped = false;
    const go = (node, off) => {
      for (const el of node.children ?? []) {
        if (stopped) return;
        if (++count > maxNodes) {
          stopped = true;
          return;
        }
        if (visit(el, off) === false) {
          stopped = true;
          return;
        }
        const shadow = shadowOf(el);
        if (shadow) go(shadow, off);
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          const doc = frameDoc(el);
          if (doc?.documentElement) {
            const r = el.getBoundingClientRect();
            go(doc.documentElement, { x: off.x + r.x + el.clientLeft, y: off.y + r.y + el.clientTop });
          }
        }
        if (el.tagName !== 'SELECT') go(el, off);
      }
    };
    go(root, offset);
    return { count, truncated: stopped };
  }

  /** elementFromPoint through shadow roots (open and closed). Coordinates are the doc's own. */
  function elementFromPointDeep(doc, x, y) {
    let el = doc.elementFromPoint(x, y);
    for (let i = 0; el && i < 32; i++) {
      const shadow = shadowOf(el);
      if (!shadow) break;
      const inner = shadow.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  /** Whether `node` is `ancestor` or inside it, crossing shadow boundaries upward. */
  function containsComposed(ancestor, node) {
    for (let n = node; n; ) {
      if (n === ancestor) return true;
      if (n.parentNode) n = n.parentNode;
      else if (n.host) n = n.host;
      else return false;
    }
    return false;
  }

  // Stable ids for scroll containers, kept in this isolated world between the
  // before-wheel and after-wheel reads.
  const scrollIds = new WeakMap();
  let nextScrollId = 0;

  /** Whether `el` is a scroll container that can actually move. */
  function isScroller(el) {
    if (!(el.scrollHeight > el.clientHeight + 4 || el.scrollWidth > el.clientWidth + 4)) return false;
    let cs;
    try {
      cs = (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
    } catch {
      return false;
    }
    // overflow:hidden (an ellipsis row) overflows but no wheel moves it.
    return /(auto|scroll|overlay)/.test(`${cs.overflowY} ${cs.overflowX}`);
  }

  /**
   * Scroll positions of the document and of every real scroll container, shadow
   * roots and same-origin frames included. No cap: a page with a hundred ellipsis
   * rows filled the old 60-entry list before the real scroller was reached.
   */
  function scrollState() {
    const scrollers = [];
    walkComposed(document.documentElement, (el) => {
      if (el === document.documentElement || el === document.body) return true;
      if (!isScroller(el)) return true;
      if (!scrollIds.has(el)) scrollIds.set(el, ++nextScrollId);
      scrollers.push({ p: String(scrollIds.get(el)), top: Math.round(el.scrollTop), left: Math.round(el.scrollLeft) });
      return true;
    }, { maxNodes: 20000 });
    return { docTop: Math.round(window.scrollY), docLeft: Math.round(window.scrollX), scrollers };
  }

  /** The nearest scroll container that holds the point, through shadow hosts. */
  function scrollerAt(x, y) {
    let node = elementFromPointDeep(document, x, y);
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.nodeType === 1 && isScroller(node)) return node;
      node = node.parentNode ?? null;
      if (node && node.nodeType === 11) node = node.host ?? null;
    }
    return null;
  }

  globalThis.__casDom = {
    scrollState,
    scrollerAt,
    version: VERSION,
    truncate,
    isField,
    textOf,
    accessibleName,
    fieldLabel,
    roleOf,
    shadowOf,
    frameDoc,
    walkComposed,
    elementFromPointDeep,
    containsComposed,
  };
})();
