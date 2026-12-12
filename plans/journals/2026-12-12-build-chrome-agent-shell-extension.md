---
title: Build chrome-agent-shell extension
date: 2026-12-12
summary: "9 phase plan executed end-to-end: 43/43 gates on Chrome for Testing 151 and stable 159, 54 unit tests, three real bugs found by measurement (B1 ring 2px, B2 lease, B3 depth limit)"
---

# Build chrome-agent-shell extension

# Build chrome-agent-shell — 9 phases

## What was asked
Execute `plans/20261212-2140-build-extension/plan.md` through verification and
review.

## What was built
A Chrome MV3 extension that lets a local AI agent drive the user's own browser:
debugger lifecycle, trusted input dispatch, screenshots, tab groups, DOM walker
with refs, a whale-blue overlay with an agent cursor, a control lease, a side
panel, origin grants, sensitive-field refusal, submit confirmation, plus a
Node daemon with an MCP stdio server, loopback bridge and HMAC pairing.

## Bugs found by measurement, not by looking

- **B1 (ring off by 2px)** — reproduced then fixed: `box-sizing: border-box` and
  `translate(-50%,-50%)` instead of a negative margin. 0.00 px at 5 points × 3 zooms.
- **B2 (two cursors)** — the lease releases on a `buttons: 0` move during an agent
  drag. Measured 67 ms to YIELDED with a real OS mouse via cliclick.
- **B3 (empty snapshots)** — the plan blamed `checkVisibility`; the measurement said
  the walker's **depth limit of 15**. canva.com: 45 → 444 interactive nodes when
  raised to 40. `checkVisibility` was also wrong, in a second, smaller way.

## Bugs found while writing the gates

- `getTargets().attached` is true for *any* debugger (DevTools, Playwright), so it
  cannot be used to adopt a session — a functional probe replaced it.
- A failed action could leave the lease HELD forever; every failing tool now
  releases it, in one wrapper.
- Failed actions after the pre-flight were not logged at all, so the panel would
  have shown only successes.
- The overlay set state on the host element, which page JS can write. State moved
  inside the closed shadow root; host tampering is reverted and counted.
- "Not watching for human input" was painted as "agent disconnected" (red).
- Glide computed its frame delta from a per-target timestamp, so the gain collapsed
  to ~0 and the cursor trailed ~18 px. Rewritten against the render clock: 8 px mean.
- Chrome synthesises one `pointermove buttons:0` at the OS cursor before a press;
  the lease now allows exactly one such artifact per press.

## Environment findings

- Chrome 159 **ignores** `--load-extension`, with or without
  `--disable-features=DisableLoadExtensionCommandLineSwitch`. Harness uses CDP
  `Extensions.loadUnpacked`; the id is stable because the manifest carries a `key`.
- No "being debugged" infobar on this build, contrary to the plan's expectation.
- `cliclick t:` fails because of the **keyboard layout**, not Accessibility as
  phase 04 recorded. `osascript` delivers OS keystrokes, which is how the
  keydown/wheel comparison was finally measured: **not distinguishable**.

## Evidence

- `npm test` — 54/54 unit tests.
- `npm run test:gates` — 43/43 on Chrome for Testing 151.0.7922.34.
- `npm run test:stable` — 43/43 on Chrome 159.0.8154.58.
- `docs/stable-verification.md`, `docs/b3-diagnosis.md`, `docs/security-model.md`,
  `docs/release.md`.

## Not done, stated plainly

- Load/memory procedure (2000 elements × 20 snapshots) not run.
- No native-messaging host executable; the manifests are generated, the other half
  is missing, and tests inject the secret directly.
- Real sites are used for diagnosis, not as regression gates.
- `<all_urls>` is inherited from the debugger requirement, so the origin grant is
  the extension's own gate, not a Chrome prompt — documented in `security-model.md`
  rather than glossed over.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
