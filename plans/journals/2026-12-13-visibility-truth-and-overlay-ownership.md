# Visibility, truth, and who owns a tab

Session on 2026-12-13, continuing the real-Chrome testing from the 12th. Six
complaints came in from use, and every one of them was about the same thing: the
product said something that was not true, or drew something that was not its.

## What was reported, and what it actually was

| Report | Cause found | Fix |
|---|---|---|
| "sao k cập nhật task list" (×3) | The list was updated in prose, not via `todo_write`, so the panel stayed stale | List written before work, updated at each boundary |
| "có scroll đâu mà cứ bảo là đang scroll" | `page_scroll` reported `scrolled: true` for 8 px of movement on a 500 px request | A scroll counts only if ≥ 20 px (flat, not proportional); result now names `via: wheel | programmatic` |
| "chuột khởi tạo ở góc màn hình" | Cursor started at (0,0), i.e. in the browser chrome | Starts at viewport centre, stays centred until the agent commands a position |
| "tab tôi tự mở vẫn dính overlay + thông báo debug" | Overlay was injected everywhere **and drawn everywhere**; the debugger stayed attached | Overlay starts hidden; only the worker can show it; `stop()` clears the target and releases every attachment |
| "không có vùng gradient mờ dần, không có animation" | The tint existed at 0.17 alpha over 44 px — invisible on a light page | A four-edge gradient veil, 88 px deep, breathing in step with the border, only while `running` |
| "chụp page bị dính overlay" | The overlay is real DOM, so `Page.captureScreenshot` included it | `capture()` hides it for exactly that call, and restores it in a `finally` |

## Bugs found while fixing, each with its own gate

1. **`scrollSnapshot`/`scrollApply` were not self-contained.** They called a module
   helper; `executeScript` serialises the function and drops module scope, so every
   scroll answered `verification-unavailable`. Invisible in unit tests, total in
   practice.
2. **The scroll fallback scrolled the window when a container was at its end.**
   It reported success by moving something the caller had not pointed at. Now the
   fallback acts only on the scroller the wheel aimed at — or on the document when
   there is no scroller at all.
3. **The ripple fired at `pos` (mid-glide) instead of `target`.** The click marker
   was drawn up to 0.6 px off the commanded point, which the iframe alignment gate
   caught.
4. **`human-input` messages were silently failing to send.** A corrupted payload in
   `reportHuman` meant `sendMessage` threw, and the only handling was
   `() => void chrome.runtime.lastError`. The lease stayed HELD while a person was
   dragging. Found by adding `inputTally` to the overlay probe — counts of human,
   agent, throttled, sendFailed — instead of guessing.
5. **The lease gate was measuring the desktop, not the product.** A freshly
   launched headful window sits at `left:-203, top:-1028`, off screen; cliclick moved
   the real pointer over the person's own Chrome and the test page received nothing.
   The gate now sets the window bounds first, and asserts the page saw the moves
   before it judges the abort.
6. **`overlay-mount` left a stale `disconnected` state.** A tab that loaded before
   the agent pointed at it stayed red after mounting, so a live cursor was drawn in
   the "agent is gone" colour.

## Evidence

- Screenshot of the overlay: `npm run test:gates` → G-Presence 1–3, G-Ownership 1–2,
  G-Truthful 1–4 and 1b, G-Lease 1–4.
- The screenshot gate has a **control**: a raw screenshot of the same page contains
  473 overlay-blue colours; the same page through `page_screenshot` contains 0.
  Without the control, "no blue" could mean the detector was broken.
- `npm test` — 66/66 unit.

## Not done

- The full suite has not been re-run green end-to-end on both channels at the time
  of writing; the last runs are recorded in `docs/stable-verification.md`.
- The MV3 wake-up latency (up to ~30 s after the worker sleeps) is unchanged.

---

# Part 2 — closing tabs, and what the harness was hiding

## Reported: "đóng các tab agent đang thực hiện"

Both attempts were refused. The refusal was real; the reason was not what it said.

```js
async function tabsClose(tabId) { ... }   // wants a scalar
return api[fnName](args ?? {});           // bridge always passes ONE object
```

`tabId` was `{ tabId: 1572147312 }`. It flowed into `isOwned()`, which looked up
`state.owned[String(obj)]` → `state.owned["[object Object]"]` → `undefined` → false
→ `TAB_NOT_OWNED`.

So `tabs_close` refused **every** tab, always, for the whole life of the tool — and
the message read like the ownership rule working correctly. The rule had never run.
Found because a user asked to close a tab and brought the screenshot.

Every other entry point destructures an object, which is why only this one broke.

**Fix:** `tabsClose({ tabId } = {})`, plus an explicit numeric check.
**Gate:** `G-Bridge 1` reads the bridge's own tool→function map and asserts every
entry point takes one args object. Verified non-vacuous by feeding it the old
signature: flagged.

## Then: a tab the agent opened by clicking was never owned

`tabs_create` was the only path that set `owned`. But clicking a link or a
*window.open* button opens a tab too — and that is how every "new project" flow on
the web works, including the Canva session this test ran against. The agent could
not group those tabs, could not close them, and left a pile behind.

**Fix (the option the user chose):** `chrome.tabs.onCreated` adopts a tab when its
opener is the target tab **and** the agent dispatched input within the last 5 s.
It is marked owned and grouped by domain.

Two gates: a link opened by `page_click` becomes owned and closable; a tab opened
from the page 5.2 s later is **not** adopted. The window has to mean something, or
"owned" degrades into "every tab that ever shared an opener".

## And: the overlay's veil stacked on itself

From a screenshot: the corner bands were more than twice as dark as intended, with a
hard vertical seam. Two mistakes in one rule — four full-viewport gradients whose
alpha summed in the corners, and a `14%` colour stop in the middle of each fade,
which drew the seam.

**Fix:** each band confined to its own strip by `background-size`/`position` (the
side bands skip the top and bottom strips), and each fade is pure edge→transparent.
**Gate:** `G-Presence 4` decodes a raw screenshot and asserts the corner is not
darker than the same depth along the edge, and that the centre of the page is still
pure white. Verified non-vacuous by restoring the old CSS: gate went red.

## The gate run's own bug

A full run came back 118/119, with `G-Panel … stay in sync` dying in `setup` as
*"browser has been closed"*. It passed 8/8 on its own. The cause was in the harness:

```js
proc.kill();
if (!proc.killed) proc.kill('SIGKILL');   // dead code
```

`proc.killed` is true the moment `kill()` is **called**, not when the process has
exited. So the escalation never ran and Chrome survived every test. Measured after a
few hundred runs: **4623** leftover profile directories and a dozen live Chrome for
Testing processes, each holding a profile. That pressure is what killed an unrelated
panel test — the flake was the harness, not the product.

**Fix:** wait for the real `exit` event, escalate to `SIGKILL` after 2 s, and only
then remove the profile.
**Evidence:** after the fix, a full 119-test run leaves 4–13 temp dirs at any moment
(the ones in flight) and zero at the end, against 4623 accumulated before.

## Result

| Channel | Version | Result |
|---|---|---|
| Chrome for Testing | 151 | **119 / 119**, exit 0 |
| Stable | 159.0.8154.58 | pending at time of writing |

## Still open

- The Canva project from the test (`1572147315`) is still broken: its title field
  has "ZLEAD" spliced into "Project Proposal". Canva's *Version history* is a Pro
  feature on this account, so there is no in-product path back to the template.
- `page_type` reports `inserted: N` truthfully but says nothing about having
  inserted **into** existing content rather than replacing it. On a contenteditable
  that distinction is the whole job. Recorded, not fixed.
