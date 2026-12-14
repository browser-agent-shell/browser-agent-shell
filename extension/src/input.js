// Input dispatch at the browser layer, through chrome.debugger.
//
// Rules that are not negotiable (phase 01 T01.2):
//   * never element.click() - that produces an untrusted event and skips the
//     browser's real hit testing;
//   * mouseMoved carries button: 'none' and buttons: 1 only while dragging;
//   * mouseReleased carries buttons: 0, always;
//   * every dispatch runs inside lease.guard() so the agent's own events can be
//     told apart from the user's.

import { sendCommand } from './debugger.js';
import * as lease from './lease.js';
import { ERR, ShellError } from './const.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Named keys. `text` is what the key types: a keyDown without it does not submit a
// form on Enter, add a newline to a textarea, or press a focused button on Space
// (measured: rawKeyDown Enter left a one-input form unsubmitted).
const KEY_CODES = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 36, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 48 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 53 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 51 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 117 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 126 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 125 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 123 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124 },
  Home: { code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 115 },
  End: { code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 119 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33, nativeVirtualKeyCode: 116 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 121 },
  Insert: { code: 'Insert', windowsVirtualKeyCode: 45 },
  ' ': { code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 49, text: ' ' },
  Space: { code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 49, text: ' ', key: ' ' },
};
for (let n = 1; n <= 12; n++) KEY_CODES[`F${n}`] = { code: `F${n}`, windowsVirtualKeyCode: 111 + n };

// US layout: the physical key and virtual key code for every printable character,
// so `code` is "Digit1" for "1" and "Comma" for "," rather than "Key1" and "Key,".
const PUNCTUATION = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188],
  '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};
const SHIFTED = {
  '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

/** Key spec for a name, or null. Printable characters carry the text they type. */
export function keySpec(name) {
  if (typeof name !== 'string' || !name) return null;
  if (KEY_CODES[name]) return KEY_CODES[name];
  if ([...name].length !== 1) return null;
  const base = SHIFTED[name] ?? name;
  let code;
  let vk;
  if (/^[a-z]$/i.test(base)) {
    code = `Key${base.toUpperCase()}`;
    vk = base.toUpperCase().charCodeAt(0);
  } else if (/^[0-9]$/.test(base)) {
    code = `Digit${base}`;
    vk = base.charCodeAt(0);
  } else if (PUNCTUATION[base]) {
    [code, vk] = PUNCTUATION[base];
  } else {
    // Any other character (accented, CJK, emoji) still types; it has no US key.
    return { code: '', windowsVirtualKeyCode: 0, text: name };
  }
  return { code, windowsVirtualKeyCode: vk, text: name, shift: Boolean(SHIFTED[name]) || /^[A-Z]$/.test(name) };
}

export const SUPPORTED_KEYS = Object.keys(KEY_CODES).filter((k) => k !== ' ');

function isMac() {
  const platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? '';
  return /mac/i.test(platform);
}

// On macOS, Cmd shortcuts are editing commands, not key events: Chrome only performs
// them when the key event names the command.
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

/** The last known pointer position and button state per tab, for interpolation and drags. */
const pointer = new Map();
export function pointerState(tabId) {
  return pointer.get(tabId) ?? null;
}
function notePointer(tabId, patch) {
  pointer.set(tabId, { ...(pointer.get(tabId) ?? { x: 0, y: 0, buttons: 0, button: 'none' }), ...patch });
}

const MODIFIERS = { alt: 1, control: 2, meta: 4, shift: 8 };
export const MODIFIER_BITS = MODIFIERS;

function modifierMask(modifiers = []) {
  return modifiers.reduce((mask, m) => mask | (MODIFIERS[m] ?? 0), 0);
}

function mouseParams(type, x, y, extra = {}) {
  return { type, x, y, button: 'none', clickCount: 1, ...extra };
}

/** Single click at viewport coordinates (CSS px). */
export async function click(tabId, { x, y, button = 'left', clickCount = 1, modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new ShellError(ERR.BAD_ARGS, 'click needs numeric x and y');
  }
  const mods = modifierMask(modifiers);
  return lease.guard(async () => {
    await sendCommand(
      tabId,
      'Input.dispatchMouseEvent',
      mouseParams('mouseMoved', x, y, { button: 'none', buttons: 0, modifiers: mods }),
    );
    await sendCommand(
      tabId,
      'Input.dispatchMouseEvent',
      mouseParams('mousePressed', x, y, { button, buttons: 1, clickCount, modifiers: mods }),
    );
    await sendCommand(
      tabId,
      'Input.dispatchMouseEvent',
      mouseParams('mouseReleased', x, y, { button, buttons: 0, clickCount, modifiers: mods }),
    );
    notePointer(tabId, { x, y, buttons: 0, button: 'none' });
    return { ok: true, dispatched: 3, x, y };
  });
}

/**
 * Drag through a list of points. Aborts at the first point after the lease is
 * lost and, per T04.4, releases the button before reporting - never leave a
 * mouse pressed.
 */
/**
 * An HTML5 drag (draggable=true) never starts from synthetic mouse events alone:
 * Chrome begins the platform drag and waits for the OS, so dragstart fired and
 * nothing moved. With Input.setInterceptDrags on, Chrome reports the drag it would
 * have started (Input.dragIntercepted, with its data) and the rest is driven with
 * Input.dispatchDragEvent. Only turned on when the press lands on a draggable
 * element; ordinary mouse drags keep the mouse-event path.
 */
const intercepted = new Map();
chrome.debugger?.onEvent?.addListener((source, method, params) => {
  if (method !== 'Input.dragIntercepted' || typeof source?.tabId !== 'number') return;
  const waiting = intercepted.get(source.tabId);
  if (waiting) waiting(params.data);
});

export async function drag(tabId, points, { stepDelayMs = 9, onPoint, html5 = false } = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'drag needs at least one point');
  }
  const [first, ...rest] = points;
  const result = { ok: true, dispatched: 0, aborted: false, html5Drag: false };
  let pressed = false;
  let dragData = null;
  if (html5) {
    await sendCommand(tabId, 'Input.setInterceptDrags', { enabled: true });
    intercepted.set(tabId, (data) => {
      dragData = data;
    });
  }

  const release = async () => {
    const last = result.lastPoint ?? first;
    await sendCommand(
      tabId,
      'Input.dispatchMouseEvent',
      mouseParams('mouseReleased', last.x, last.y, { button: 'left', buttons: 0 }),
    );
    pressed = false;
    result.dispatched += 1;
  };

  try {
    await lease.guard(async () => {
      // No approach move before the press: a drag must emit zero moves with
      // buttons: 0, because that exact shape is the signal the lease uses to
      // recognise the human taking over (phase 01 T01.2, phase 04 T04.1).
      if (onPoint) await onPoint(first);
      await sendCommand(
        tabId,
        'Input.dispatchMouseEvent',
        mouseParams('mousePressed', first.x, first.y, { button: 'left', buttons: 1 }),
      );
      pressed = true;
      result.dispatched += 2;
      result.lastPoint = first;

      for (const p of rest) {
        if (!lease.isHeld()) {
          result.ok = false;
          result.aborted = true;
          result.reason = 'lease-lost';
          result.at = p;
          break;
        }
        if (onPoint) await onPoint(p);
        if (dragData) {
          // The page's drag is under way: move it as a drag, not as a mouse.
          await sendCommand(tabId, 'Input.dispatchDragEvent', {
            type: result.html5Drag ? 'dragOver' : 'dragEnter',
            x: p.x,
            y: p.y,
            data: dragData,
          });
          result.html5Drag = true;
        } else {
          await sendCommand(
            tabId,
            'Input.dispatchMouseEvent',
            // An HTML5 drag starts only from a move that carries the pressed button.
            mouseParams('mouseMoved', p.x, p.y, { button: html5 ? 'left' : 'none', buttons: 1 }),
          );
          // Chrome reports the intercepted drag shortly after the move that starts it.
          if (html5 && !dragData) await sleep(20);
        }
        result.lastPoint = p;
        result.dispatched += 1;
        if (stepDelayMs) await sleep(stepDelayMs);
      }
    });
  } finally {
    if (dragData && result.lastPoint) {
      const last = result.lastPoint;
      const kind = result.aborted ? 'dragCancel' : 'drop';
      await sendCommand(tabId, 'Input.dispatchDragEvent', { type: kind, x: last.x, y: last.y, data: dragData }).catch(() => {});
      result.dispatched += 1;
    }
    if (html5) {
      intercepted.delete(tabId);
      await sendCommand(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
    if (pressed) {
      await release().catch(() => {});
      if (result.aborted) await lease.finishYield();
    }
  }
  if (result.lastPoint) notePointer(tabId, { x: result.lastPoint.x, y: result.lastPoint.y, buttons: 0, button: 'none' });
  return result;
}

/**
 * Insert text. `Input.insertText` produces one input event, which is right for
 * long strings but does not fire per-key handlers. Callers that need real
 * keydown per character (validation, autocomplete) pass { perKey: true }.
 */
export async function type(tabId, text, { perKey = false, delayMs = 0 } = {}) {
  if (typeof text !== 'string') throw new ShellError(ERR.BAD_ARGS, 'type needs a string');
  return lease.guard(async () => {
    if (!perKey) {
      await sendCommand(tabId, 'Input.insertText', { text });
      return { ok: true, inserted: text.length };
    }
    let inserted = 0;
    for (const ch of text) {
      // A person who takes over mid-word, or presses Pause, stops the typing here:
      // otherwise the rest of the text lands in whatever they just clicked.
      stopIfLost({ inserted });
      await sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        text: ch,
        key: ch,
        unmodifiedText: ch,
      });
      await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      inserted += ch.length;
      if (delayMs) await sleep(delayMs);
    }
    return { ok: true, inserted: text.length, perKey: true };
  });
}

/** Throw LEASE_LOST / PAUSED with how far the loop got. */
function stopIfLost(progress) {
  try {
    lease.assertHeld();
  } catch (err) {
    err.extra = { ...(err.extra ?? {}), ...progress };
    throw err;
  }
}

/**
 * Clear the focused field, the way a person would.
 *
 * Two other routes were tried and both failed, measured rather than assumed:
 *
 *   - a key event with `commands: ['selectAll']` returned success and changed nothing;
 *   - selecting the content in the page (input.select(), which is what a person's Cmd+A
 *     produces) and then Input.insertText did not replace it either, because a selection
 *     made from an isolated world does not reach the renderer that insertText consults.
 *     Typing into Wikipedia's search box produced "tocoChrChrome Chrome web components".
 *
 * So this deletes with Backspace, one keystroke per character, through the same CDP
 * session that will type. Slower and certain, which for a field with an existing value
 * is the right trade: a fast wrong answer is what this bug was.
 */
export async function clearField(tabId, length) {
  const count = Math.min(Math.max(0, Number(length) || 0), 500);
  if (!count) return { ok: true, cleared: 0 };
  return lease.guard(async () => {
    for (let i = 0; i < count; i++) {
      stopIfLost({ cleared: i });
      await sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace' });
    }
    return { ok: true, cleared: count };
  });
}

/** One named key with optional modifiers. */
export async function key(tabId, { key: name, code, modifiers = [] } = {}) {
  const spec = keySpec(name);
  if (!spec) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `unknown key: ${name}. Use a single character or one of: ${SUPPORTED_KEYS.join(', ')}.`,
    );
  }
  const mods = modifierMask(modifiers);
  const keyName = spec.key ?? name;
  const base = {
    key: keyName,
    code: code ?? spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.nativeVirtualKeyCode ?? spec.windowsVirtualKeyCode,
    modifiers: mods,
  };
  // A key with Ctrl, Cmd or Alt is a shortcut, not text.
  const shortcut = modifiers.includes('control') || modifiers.includes('meta') || modifiers.includes('alt');
  const down = { type: spec.text && !shortcut ? 'keyDown' : 'rawKeyDown', ...base };
  if (spec.text && !shortcut) {
    down.text = spec.text;
    down.unmodifiedText = spec.text;
  }
  const command = modifiers.includes('meta') && isMac() ? MAC_COMMANDS[String(keyName).toLowerCase()] : null;
  if (command) down.commands = [command === 'undo' && modifiers.includes('shift') ? 'redo' : command];
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchKeyEvent', down);
    await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    return { ok: true, key: keyName };
  });
}

/** Wheel scroll at a point. */
export async function scroll(tabId, { x, y, deltaX = 0, deltaY = 600 } = {}) {
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
      button: 'none',
      buttons: 0,
      modifiers: 0,
    });
    return { ok: true, deltaX, deltaY };
  });
}

export async function moveMouse(tabId, { x, y }) {
  return lease.guard(async () => {
    await sendCommand(
      tabId,
      'Input.dispatchMouseEvent',
      mouseParams('mouseMoved', x, y, { button: 'none', buttons: 0 }),
    );
    notePointer(tabId, { x, y });
    return { ok: true, x, y };
  });
}

export { modifierMask };

/** Raw press without release. The caller must release (mouseUp / drag / orphan sweep). */
export async function mouseDown(tabId, { x, y, button = 'left', modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ShellError(ERR.BAD_ARGS, 'mouse_down needs x and y');
  const mods = modifierMask(modifiers);
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchMouseEvent', mouseParams('mouseMoved', x, y, { button: 'none', buttons: 0, modifiers: mods }));
    await sendCommand(tabId, 'Input.dispatchMouseEvent', mouseParams('mousePressed', x, y, { button, buttons: 1, modifiers: mods }));
    notePointer(tabId, { x, y, buttons: 1, button });
    return { ok: true, x, y, button };
  });
}

/** Raw release. Idempotent: releasing when nothing is pressed is not an error. */
export async function mouseUp(tabId, { x, y, button = 'left', modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ShellError(ERR.BAD_ARGS, 'mouse_up needs x and y');
  const mods = modifierMask(modifiers);
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchMouseEvent', mouseParams('mouseReleased', x, y, { button, buttons: 0, modifiers: mods }));
    notePointer(tabId, { x, y, buttons: 0, button: 'none' });
    return { ok: true, x, y, button };
  });
}

/**
 * Hover: interpolated moves from the last known pointer position, so hover-only UI
 * (menus, hover intent, things the path crosses) sees a path rather than a jump.
 * While a button is held (page_mouse_down), the moves carry it, which is a drag.
 */
export async function mouseMove(tabId, { x, y, steps = 1, durationMs = 0, modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ShellError(ERR.BAD_ARGS, 'mouse_move needs x and y');
  const count = Math.max(1, Math.min(60, steps));
  const mods = modifierMask(modifiers);
  const from = pointer.get(tabId) ?? null;
  const held = from?.buttons ? from.button : null;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
  return lease.guard(async () => {
    for (let i = 1; i <= count; i++) {
      if (held) stopIfLost({ steps: i - 1 });
      const t = ease(i / count);
      const px = from ? from.x + (x - from.x) * t : x;
      const py = from ? from.y + (y - from.y) * t : y;
      await sendCommand(
        tabId,
        'Input.dispatchMouseEvent',
        mouseParams('mouseMoved', +px.toFixed(2), +py.toFixed(2), {
          button: held ?? 'none',
          buttons: held ? 1 : 0,
          modifiers: mods,
        }),
      );
      if (durationMs && i < count) await sleep(Math.max(1, Math.round(durationMs / count)));
    }
    notePointer(tabId, { x, y });
    return { ok: true, x, y, steps: count, held: Boolean(held), from: from ? { x: from.x, y: from.y } : null };
  });
}

/** Hold a key for a while, then always release it. */
export async function holdKey(tabId, { key: name, durationMs = 300, modifiers = [] } = {}) {
  const spec = keySpec(name);
  if (!spec) {
    throw new ShellError(ERR.BAD_ARGS, `unknown key: ${name}. Use a single character or one of: ${SUPPORTED_KEYS.join(', ')}.`);
  }
  const holdMs = Math.max(20, Math.min(5000, durationMs));
  const mods = modifierMask(modifiers);
  const base = {
    key: name,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.nativeVirtualKeyCode ?? spec.windowsVirtualKeyCode,
    modifiers: mods,
  };
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    try {
      await sleep(holdMs);
    } finally {
      // A held key that never lifts poisons the page for every later action.
      await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base }).catch(() => {});
    }
    return { ok: true, key: name, heldMs: holdMs };
  });
}
