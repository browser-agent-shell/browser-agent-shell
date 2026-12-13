# Verification on Chrome stable

This file records the **last run**, not the probe runs from the spike. If a number
here disagrees with `docs/verification.md`, this file is newer.

## Run

| | |
| --- | --- |
| Date | 2026-12-12 |
| Chrome | **Google Chrome 159.0.8154.58** (`/Applications/Google Chrome.app`), the user's stable build |
| Command | `npm run test:stable` |
| Result | **93 tests, 93 pass, 0 fail**, 135 s |
| Hardware | Apple Silicon macOS, display DPR 2 |

Compare: `npm run test:gates` on Chrome for Testing 151.0.7922.34 also passes 93/93.

Gates run **headless** by default, so a run does not open windows on the machine.
The one exception is G-Lease, which moves the real OS mouse and therefore needs a
real window; it asks for one itself.

## How the extension is loaded on stable

`--load-extension` is **ignored** on this build. Verified directly:

| Attempt | Result |
| --- | --- |
| `--disable-extensions-except=… --load-extension=…` | no service worker appears; `chrome://extensions` lists nothing |
| same plus `--disable-features=DisableLoadExtensionCommandLineSwitch` | same: still not loaded |
| CDP `Extensions.loadUnpacked` with `--enable-unsafe-extension-debugging` | loads, id `pjmldnpglfpgifakoopolakbefmpaehp` |

So the harness spawns Chrome with a remote-debugging port and calls
`Extensions.loadUnpacked` (`tests/e2e/_harness.mjs`). The id is stable because
`manifest.json` carries a fixed `key`. A person installing for real uses
`chrome://extensions` → Load unpacked (`docs/release.md`).

## Gates

| Gate | Command | Measured on stable 159 |
| --- | --- | --- |
| G-Align | `npm run test:overlay-align` | dot + cursor-tip offset **0.00 px** at 5 points × zoom 1.0/1.1/1.5; `hasRing === false` (the ring was removed) |
| G-Click | `npm run test:click-through` | 1 click per dispatch, `elementFromPoint` at the cursor = the button |
| G-Trusted | `npm run test:trusted` | 100/100 clicks `isTrusted`; 89/89 drag moves `buttons: 1`; **0** `buttons: 0` while pressed |
| G-Lag | `npm run test:cursor-lag` | immediate p95 **0 px**; glide p50 7.18 / p95 8.98 px, 0 dropped frames at 119.6 fps; settles in 143–162 ms |
| G-Lease | `npm run test:lease` | person's OS mouse → agent **YIELDED**, aborted at point 16, 0 segments drawn from the person's coordinates |
| G-Tooltip | `npm run test:tooltip` | 5 gates: label matches the action, never shows typed text, flips inside the viewport, fades after 1.9 s, hidden on pause, never blocks a click |
| G-Dialog | `npm run test:dialog` | 7 gates: unarmed confirm auto-dismisses and is *reported*; armed confirm makes the page see `true`; decline/disarm leave nothing armed |
| G-Truncation | `npm run test:truncation` | 3 gates: node and depth cuts are named; the MCP result carries the notice outside the envelope |
| G-Find | `npm run test:find` | 5 gates: 231 bytes vs a 46 KB outline on the same page; ref clicks with no snapshot |
| G-ReadText / G-Console | `npm run test:read-tools` | 5 gates: no field value in page text; console + uncaught exception both captured; buffer does not cross documents |
| G-Frame | `npm run test:iframe` | 5 gates: one- and two-level iframe coordinates match the page's own calculation; real per-frame grant |
| G-Focus | `npm run test:focus` | `page_type` works on a background tab and the front tab does not change |
| G-Pointer | `npm run test:pointer` | 5 gates: press/release trusted; orphaned press released and logged; hover menu opens; held key releases after 306 ms |
| G-Batch | `npm run test:batch` | 6 gates: 10 clicks in one call; submit step asks once up front; lease abort names the step |
| G-UX | `npm run test:ux` | 5 gates: ⌘E / ⇧⌘E bound; resize never moves the window; zoom clamps and the overlay still aligns |
| G-Stale | `npm run test:stale-ref` | stale ref refused, page received **0** clicks |
| G-Sensitive | `npm run test:sensitive` | 12 sensitive fields, **0** typed into; 3 plain fields still work |
| G-Isolation | `npm run test:shadow` | `host.shadowRoot === null`; page CSS and attribute writes reverted, counted |
| G-Stable | `npm run test:stable` | this run |

Supporting measurements from the same run:

```
screenshot: {"css":[140,44],"pixels":[280,88],"dpr":2}
B1 reproduced: {"legacyDx":2,"legacyDy":2,"legacyW":38,"fixedDx":0,"fixedDy":0,"fixedW":34}
panel sync:  {"transitions":20,"pausedTransitions":10}
MCP tools: 26
G-Lag:       immediate p95 0 px; glide p50 8.17 / p95 10.80 px; settles 147–172 ms
G-Lease:     YIELDED, aborted at point 16 of a 90-point drag
```

Note on G-Lease latency: the gate asserts ≤ 120 ms from the person's first move to
YIELDED. Individual runs report single-digit to ~70 ms depending on where in the
drag the takeover lands; the number printed above is the abort point, not a fixed
latency figure.

## Tool surface

`tools/list` returned **26** tools at the time of this run: the phase-05 thirteen, plus `page_dialog`,
`page_find`, `page_get_text`, `page_console`, `page_mouse_down`, `page_mouse_up`, `page_mouse_move`,
`page_hold_key`, `page_cursor_position`, `page_batch`, `update_plan`, `resize_window`, `zoom`.
`tabs_focus` was added after this run (phase 14 of the parity plan), so the surface is now 27; the
measured line above is left as it was recorded.
`tests/unit/tools-schema.test.mjs` is the source of truth for the count and asserts that any
tool beyond phase 05 is accounted for by `plans/20261212-2300-parity-gaps`.

## Infobar

Stable 159 shows **no** "Chrome is being debugged" infobar while `chrome.debugger`
is attached to a tab in this configuration. This contradicts the expectation in
phase 08 T08.2, so it is recorded as measured rather than assumed:

- Observed on every gate run that attached the debugger (all of them).
- No layout shift was needed: G-Align measures `getBoundingClientRect()` of the
  overlay in the same coordinate system CDP uses, and it passes at 0.00 px with
  the infobar absent.
- If a future Chrome version shows the bar, the alignment gate would catch a
  viewport change immediately — that is the point of measuring instead of looking.

## The open question from phase 04 — now closed

Phase 04 left this unresolved: *can `keydown` and `wheel` from the agent be told
apart from a person's by event properties?*

Measured on stable 159 with the page logging every event:

| Source | Event | Properties seen by the page |
| --- | --- | --- |
| Agent, CDP `Input.dispatchKeyEvent` | `keydown` `a` | `isTrusted: true`, `code: KeyA`, `isComposing: false` |
| Person, OS keystroke (`osascript … keystroke "b"`) | `keydown` `b` | `isTrusted: true`, `code: KeyB`, `isComposing: false` |
| Agent, CDP `Input.dispatchMouseEvent type:mouseWheel` | `wheel` | `isTrusted: true`, `deltaMode: 0`, scrolled 0 → 400 px |
| Person, OS scroll | `wheel` | `isTrusted: true`, `deltaMode: 0` |

**Conclusion: not distinguishable.** The only difference is which key was pressed.
This confirms the assumption phase 04 shipped with, so the lease keeps classifying
`keydown`/`wheel` by the dispatch time window alone. That is now a measured
limitation, not an unexamined one — it is listed in `docs/security-model.md`
under "Known gaps".

One correction to phase 04's note: it recorded that `cliclick` could not deliver
keyboard events ("probably a missing Accessibility permission"). `cliclick t:`
still fails on this machine — **because of the keyboard layout**, not permissions,
and it says so: *"cliclick cannot handle your keyboard layout"*. `osascript` with
System Events does deliver OS keystrokes to the page, which is how the table above
was produced. So the earlier "no events reached the page" result was a tooling
problem, not a browser one.

## Zoom and DPR

| Condition | Result |
| --- | --- |
| Page zoom 100% / 110% / 150% | G-Align 0.00 px at all three |
| Display DPR 2 | screenshot 140×44 CSS px → 280×88 pixels, reported as `dpr: 2` separately from `cssWidth`/`cssHeight` |

Zoom is applied with `chrome.tabs.setZoom` inside the gate, and the overlay is
measured in CSS pixels, which is also what `Input.dispatchMouseEvent` takes — no
DPR multiplication anywhere in the overlay or the input path.

## Load and memory

Not measured on stable. The snapshot budget is time-based (1.5 s) and count-based
(50 000 nodes), and the static-page gate snapshots 231 nodes in 1.5 ms, but the
"2000 elements × 20 snapshots, watch RSS" procedure from phase 08 T08.4 has **not**
been run. Recorded here so the gap is visible rather than implied.

## Verified on a real page (2026-12-13)

Five bugs were reported from actual use on ChatGPT and DeepSeek, then fixed and
re-measured on a live SPA. These are the numbers after the fix, from the real page:

| Reported | Measured after the fix |
| --- | --- |
| `page_scroll` said ok while the page did not move | returns `{scrolled, by, where}`; on DeepSeek: `scrolled: true, by: {0, 8}, where: element` |
| Refs pointing at 0×0 at (0,0) | **0** refs with a zero box; 86 zero-box and 2 `notClickable` elements are counted in diagnostics instead of getting a ref |
| `page_get_text` read the sidebar | `region: "main"`, text starts with the page's own content |
| The cursor could sit on empty background | `page_cursor_position` returns `under: {tag, id, name, box}` for the element beneath it |
| No way back after the person intervened | the agent resumes on its next action once the person has been idle 600 ms (G-Lease 4) |

Two more bugs found while measuring, both fixed:

- the test fixture measured the viewport before Chrome finished settling it
  (605 px → 557 px over ~150 ms), which made the same gate pass on Chrome for
  Testing and fail on stable;
- an element clipped at the bottom of its scroll container was clicked at its
  geometric centre, which lay outside the viewport. Clicks now target the centre of
  the **visible** part.

## Known limitation found in this session: wake-up latency

After the MV3 worker has been suspended, the extension takes up to ~30 s to resume
long-polling (Chrome's minimum alarm period). A tool call that arrives in that
window times out after the daemon's 30 s budget, even though nothing is broken.
Measured directly: `lsof -i :8899` showed no connection for 55 s, then two.

This is a real cost: the first agent call after an idle period can fail and look
like a bug. Options, in order of preference:

1. raise the daemon's job timeout to ~45 s so the call waits for the alarm instead
   of failing (one constant, no protocol change);
2. keep the panel open, which holds a port and keeps the worker alive;
3. daemon-side: if no poller has been seen for 20 s, return `EXTENSION_ASLEEP`
   immediately so the agent retries rather than waiting.

Not yet implemented — recorded here rather than glossed over.

## 2026-12-13 — visibility and ownership

Same suite, two channels, both green after the changes in
`plans/journals/2026-12-13-visibility-truth-and-overlay-ownership.md`:

| Channel | Version | Result |
|---|---|---|
| Chrome for Testing | 151 | 113 / 113, exit 0 |
| Stable | 159.0.8154.58 | 113 / 113, exit 0 |

New gates in that run:

- **G-Presence 1–3** — the gradient veil is present, covers the viewport, does not
  take the hit test; only a `running` agent breathes; and a screenshot through the
  product contains zero overlay-blue pixels while a raw screenshot of the same page
  contains 473. The control matters: without it, "no blue" could just mean broken
  detection.
- **G-Ownership 1–2** — a tab with no agent target computes `display: none` for the
  overlay host and a 0×0 box; the target tab shows it; `stop()` clears the target
  and leaves `debug.attachedTabIds()` empty.
- **G-Truthful 1b** — a wheel the page swallows is reported as
  `via: 'programmatic'`, not as the wheel working.
- **G-Lease 1** now asserts the person's pointer actually reached the page before it
  judges the abort, and sets the window bounds first: a headful window launches at
  `left:-203, top:-1028` on this machine, off screen, so the gate had been measuring
  the desktop's z-order.

## What this run does not prove

The most important line in this document: **every gate runs against a throwaway
profile**, loaded through `Extensions.loadUnpacked`. Nothing here proves the
extension works in the person's real profile, with their logins, their 40 tabs and
their sites' CSP. That first run is a manual step with its own checklist:
`docs/first-run.md`.

- **Real-world sites.** The gates use local pages built to be adversarial for the
  specific bug each one covers. `docs/b3-diagnosis.md` has measurements on
  canva.com and platform.deepseek.com, but those are diagnosis runs, not gates.
- **Long sessions.** No gate runs for hours; MV3 service-worker suspension during
  a long agent session is tested by killing the worker, not by waiting.
- **A second display at a different DPR.** Only the primary display was used.
- **The native messaging host.** No host executable exists yet; tests inject the
  bridge secret directly (`docs/release.md`).

## Reproduce

```sh
npm install
npm run test:gates     # Chrome for Testing 151
npm run test:stable    # the user's stable Chrome
node scripts/build.mjs
sh scripts/uninstall.sh --dry-run
```
