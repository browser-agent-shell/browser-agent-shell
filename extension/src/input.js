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

const KEY_CODES = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 36 },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 48 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 53 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 51 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 117 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 126 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 125 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 123 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124 },
  ' ': { code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 49 },
};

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
    return { ok: true, dispatched: 3, x, y };
  });
}

/**
 * Drag through a list of points. Aborts at the first point after the lease is
 * lost and, per T04.4, releases the button before reporting - never leave a
 * mouse pressed.
 */
export async function drag(tabId, points, { stepDelayMs = 9, onPoint } = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'drag needs at least one point');
  }
  const [first, ...rest] = points;
  const result = { ok: true, dispatched: 0, aborted: false };
  let pressed = false;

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
        await sendCommand(
          tabId,
          'Input.dispatchMouseEvent',
          mouseParams('mouseMoved', p.x, p.y, { button: 'none', buttons: 1 }),
        );
        result.lastPoint = p;
        result.dispatched += 1;
        if (stepDelayMs) await sleep(stepDelayMs);
      }
    });
  } finally {
    if (pressed) {
      await release().catch(() => {});
      if (result.aborted) await lease.finishYield();
    }
  }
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
    for (const ch of text) {
      await sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        text: ch,
        key: ch,
        unmodifiedText: ch,
      });
      await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      if (delayMs) await sleep(delayMs);
    }
    return { ok: true, inserted: text.length, perKey: true };
  });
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
  const spec = KEY_CODES[name] ?? (name?.length === 1 ? { code: `Key${name.toUpperCase()}`, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0) } : null);
  if (!spec) throw new ShellError(ERR.BAD_ARGS, `unknown key: ${name}`);
  const mods = modifierMask(modifiers);
  const base = {
    key: name,
    code: code ?? spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.nativeVirtualKeyCode ?? spec.windowsVirtualKeyCode,
    modifiers: mods,
  };
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    return { ok: true, key: name };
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
    return { ok: true, x, y, button };
  });
}

/** Raw release. Idempotent: releasing when nothing is pressed is not an error. */
export async function mouseUp(tabId, { x, y, button = 'left', modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ShellError(ERR.BAD_ARGS, 'mouse_up needs x and y');
  const mods = modifierMask(modifiers);
  return lease.guard(async () => {
    await sendCommand(tabId, 'Input.dispatchMouseEvent', mouseParams('mouseReleased', x, y, { button, buttons: 0, modifiers: mods }));
    return { ok: true, x, y, button };
  });
}

/** Hover: several interpolated moves, so hover-only UI (menus) actually opens. */
export async function mouseMove(tabId, { x, y, steps = 1, durationMs = 0, modifiers = [] } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ShellError(ERR.BAD_ARGS, 'mouse_move needs x and y');
  const count = Math.max(1, Math.min(60, steps));
  const mods = modifierMask(modifiers);
  return lease.guard(async () => {
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      await sendCommand(
        tabId,
        'Input.dispatchMouseEvent',
        mouseParams('mouseMoved', x, y, { button: 'none', buttons: 0, modifiers: mods }),
      );
      if (durationMs && i < count) await sleep(Math.max(1, Math.round(durationMs / count)));
    }
    return { ok: true, x, y, steps: count };
  });
}

/** Hold a key for a while, then always release it. */
export async function holdKey(tabId, { key: name, durationMs = 300, modifiers = [] } = {}) {
  const spec = KEY_CODES[name] ?? (name?.length === 1 ? { code: `Key${name.toUpperCase()}`, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0) } : null);
  if (!spec) throw new ShellError(ERR.BAD_ARGS, `unknown key: ${name}`);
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
