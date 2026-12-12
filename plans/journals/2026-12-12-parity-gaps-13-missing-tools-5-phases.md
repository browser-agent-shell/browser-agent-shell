---
title: "Parity gaps: 13 missing tools, 5 phases"
date: 2026-12-12
summary: "Implemented plans/20261212-2300-parity-gaps end to end: 26 tools total, dialog redesigned from measurement (arm-then-act), 92/92 gates on Chrome for Testing 151 and stable 159"
---

# Parity gaps: 13 missing tools, 5 phases

# Parity gaps — 5 phases, 13 new tools, one wrong premise

## What was asked
Execute `plans/20261212-2300-parity-gaps/plan.md`: close the gaps found against
Claude in Chrome.

## Result
26 tools (was 13). 92 e2e gates + 54 unit tests, all green on Chrome for Testing
151.0.7922.34 **and** stable 159.0.8154.58.

| Phase | Added | Gate |
| --- | --- | --- |
| 09 | `page_dialog`, truncation reporting, real per-frame grant | 7 + 3 |
| 10 | `page_find`, `page_get_text`, `page_console` | 5 + 5 |
| 11 | content script in every frame, two-level frame offsets, focus emulation | 5 + 1 |
| 12 | `page_mouse_down/up/move`, `page_hold_key`, `page_cursor_position`, `page_batch` | 5 + 6 |
| 13 | ⌘E / ⇧⌘E, context menu, notifications, `update_plan`, `resize_window`, `zoom` | 5 |

## The premise that was wrong
Phase 09 was written to stop dialogs freezing the page. Measured: they don't. Chrome
auto-dismisses ~13 ms after opening, and the page silently receives `false`. That is
worse than a freeze, because every tool call reports success.

There is no way to hold a dialog open and ask the user, so the design became
**arm, then act**: the user approves the intent before the action, and the handler
answers synchronously to win the 13 ms race. `status` reports the auto-dismissal so
an agent can see its confirm did not happen.

## Bugs found while writing the gates
- Element inside an iframe is from another realm, so `instanceof Element` is false —
  the walker silently skipped all iframe content.
- `chrome.tabs.sendMessage` without `frameId` answers from a random frame; an
  overlay inside an iframe returned coordinates offset by the frame's position.
- `elementFromPoint` cannot test visibility: an element below the fold is visible but
  no viewport point hits it. Removed from `find`.
- The test harness ignored the requested viewport, so the window stayed ~756×413 and
  the lower half of every test page was off-screen. Several "product bugs" were this.
- Batch never detected submit-shaped steps because it read `args.name` and a batch
  step only carries `ref`.
- Reading the cursor position released a held mouse button; only actions should.
- A press-then-click left the button held across tools; now every action releases an
  orphaned press and logs `orphan-press`.

## Not done, with reasons
`Page.bringToFront`, `startScreencast`, `Input.cancelDragging`,
`Network.setBypassServiceWorker`, panel zoom keys — each has a written reason in
`docs/parity-with-claude-in-chrome.md`. `bringToFront` especially: pulling the user's
tab forward is a violation, and focus emulation already gets input to the page.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
