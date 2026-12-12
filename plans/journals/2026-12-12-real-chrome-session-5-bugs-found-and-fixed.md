---
title: "Real-Chrome session: 5 bugs found and fixed"
date: 2026-12-12
summary: "First real-profile session. Found 0x0 refs, false scroll success, sidebar text, blind cursor, dead lease resume. All fixed and re-measured on DeepSeek SPA; 105 gates green on Testing and stable."
---

# Real-Chrome session: 5 bugs found and fixed

# First real-Chrome session — five bugs, five fixes, one limitation

## Context
Extension loaded into the person's real Chrome, connected through the native
messaging host (no pasted secret). Then used to drive ChatGPT with a real prompt.

## What broke, measured on the live page
1. `page_scroll` returned `ok: true` while the page moved **0 px**.
2. `page_snapshot` handed out **14 refs with a 0×0 box at (0,0)** — clicking one
   would hit the top-left corner.
3. `page_get_text` started with "Skip to content New chat Search Pinned…" — the
   sidebar, not the page.
4. The overlay drew the cursor at any coordinate, including empty background, and
   reported that as its position.
5. After a person touched the page, the agent never resumed.

## Root causes
- Scroll: CDP wheel lands on the element under the pointer; a SPA whose scroll
  container is a nested div ignores a document-level wheel. Fix: dispatch, then
  read scroll positions before/after keyed **by element**, and report
  `{scrolled, by, where}` — including `scrolled: false` with a reason.
- Refs: the walker computed visibility correctly but still assigned refs. Fix: no
  ref for anything without a box; count them in `skipped.notClickable`.
- Text: `body.innerText` includes chrome. Fix: score candidate regions by text
  minus link text, prefer `<main>`; report which region was read.
- Cursor: no hit test. Fix: `page_cursor_position` now reports `under`.
- Lease: `YIELDED` never transitioned back. The user chose auto-resume after
  600 ms idle; documented in policy terms.

## Three more found while fixing
- Test fixture measured the viewport before Chrome settled it (605 → 557 px over
  ~150 ms). Same gate passed on Chrome for Testing, failed on stable — the
  difference was timing, not behaviour.
- An element clipped at the bottom of its scroll container was clicked at its
  geometric centre, which lay outside the viewport. Now clicks the centre of the
  **visible** part.
- Gate-suite daemons published and then deleted `~/.chrome-agent-shell/session.json`,
  killing the live daemon's bridge. Now only a daemon on the default port publishes.

## Evidence
- 105/105 e2e gates on Chrome for Testing 151 and 105/105 on stable 159.
- 65/65 unit tests.
- Re-measured on DeepSeek SPA: 0 zero-box refs, `region: "main"`,
  `scrolled: true / where: element`, `under.hit: true`.

## Known limitation
MV3 suspension leaves up to ~30 s where no poll arrives; a call in that window
times out. Measured with `lsof -i :8899` (0 connections for 55 s, then 2).
Options recorded in docs/stable-verification.md; not implemented.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
