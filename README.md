# Chrome Agent Shell

[![GitHub Sponsors](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/vuvv-dev)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Buy%20me%20a%20coffee-FF5E5B?logo=kofi&logoColor=white)](https://ko-fi.com/vovanvu)

An AI agent that drives **your own Chrome**, in your logged-in profile, with a
visible overlay so you can always see what it is doing and stop it.

The product is called Chrome Agent Shell. The repository, the Homebrew formula and
the commands keep the lowercase `chrome-agent-shell` form, because those are
identifiers rather than names.

It is not a headless browser and not a separate profile. There is no cookie
export, no Playwright session, no re-login. The agent works in the window you
are already using, and Chrome shows its own "started debugging this browser"
notice while that is happening.

Status: working. 124 end-to-end gates and 66 unit tests pass on Chrome for
Testing 151. See [Verification](#9-verification) for what that does and does not
prove.

---

## Contents

1. [Why the architecture is what it is](#1-why-the-architecture-is-what-it-is)
2. [What the agent can do](#2-what-the-agent-can-do)
3. [The overlay](#3-the-overlay)
4. [The side panel](#4-the-side-panel)
5. [Tab ownership and grouping](#5-tab-ownership-and-grouping)
6. [Safety model](#6-safety-model)
7. [Install and run](#7-install-and-run)
8. [The daemon and the bridge](#8-the-daemon-and-the-bridge)
9. [Verification](#9-verification)
10. [Known limitations](#10-known-limitations)

---

## 1. Why the architecture is what it is

One constraint decides everything else.

Since Chrome 136, `--remote-debugging-port` and `--remote-debugging-pipe` are
ignored for the default profile. This is deliberate hardening against cookie and
session theft, and it is why Playwright and Puppeteer cannot attach to the Chrome
you use: they have to launch their own profile, which means starting without
your sessions.

So the control layer cannot live outside the browser. It lives inside an MV3
extension, which gets CDP through `chrome.debugger` without a port and without a
relaunch.

That choice then forces the rest:

- **Input goes through the browser, not the DOM.** `Input.dispatchMouseEvent`
  produces events with `isTrusted: true`. A `element.click()` does not, and
  modern apps ignore those: canvases do not draw, menus do not open. Everything
  that acts goes through CDP.
- **Reading goes through the DOM.** A snapshot walk is far cheaper and more
  precise than a screenshot for text. Screenshots exist as the second way to
  look, for canvas apps and layouts where the walk returns little.
- **The agent needs its own pointer.** The person's mouse and the agent's mouse
  are two independent sources that overlap. Measured: 90 CDP moves reported
  `buttons: 1`, 10 real OS moves reported `buttons: 0`. Without arbitration the
  agent's own drags get cancelled by the person's hand resting on the mouse.

The full diagnosis, including the failures that shaped it, is in
[`docs/b3-diagnosis.md`](docs/b3-diagnosis.md) and
[`docs/claude-bundle-analysis.md`](docs/claude-bundle-analysis.md).

---

## 2. What the agent can do

26 tools, in four groups. Everything below is implemented and gated; the tool
schemas live in [`shared/mcp-tools.mjs`](shared/mcp-tools.mjs).

### Read the page

| Tool | What it does |
| --- | --- |
| `tabs_list` | Open tabs, with ownership, group and which one is the target |
| `page_snapshot` | Interactive elements with `[eN]` refs, boxes, roles, names. `maxDepth` 5 to 300 |
| `page_get_text` | Page text, taken from the content region rather than the navigation |
| `page_find` | Locate elements by name, returning refs and boxes |
| `page_frames` | Frame tree, for content inside iframes |
| `page_screenshot` | PNG of the viewport or a clipped element |
| `page_console` | Console messages the page logged |
| `page_cursor_position` | Where the overlay cursor is, and what is under it |

Snapshots are scoped to one document, with a `snapshotId`. A ref from an older
snapshot fails closed rather than guessing: a stale ref clicks nothing and says
so, which matters on SPAs where the element you meant has been replaced.

### Act on the page

| Tool | Notes |
| --- | --- |
| `page_click` | By ref or by coordinate, through trusted input |
| `page_type` | Into a ref. Refuses password, one-time-code and payment fields |
| `page_key` | Named keys with modifiers |
| `page_hold_key` | Hold a key down, for games and canvas apps |
| `page_drag` | A path of points with a real press held across it |
| `page_scroll` | Reports whether the page actually moved, and by which mechanism |
| `page_mouse_down` / `page_mouse_up` / `page_mouse_move` | Low-level pointer control |
| `page_dialog` | Arm then accept or dismiss a `confirm`, `alert` or `prompt` |
| `page_batch` | Several actions in one call, with the same checks per action |
| `page_navigate` | URL or history movement |

`page_scroll` is worth calling out. It measures the scroll position before and
after, and reports `scrolled: false` with a reason when nothing visible moved,
rather than claiming success. A page that gives you 8 px of a 500 px gesture has
not scrolled in any sense a person would accept. The result also says whether it
was the wheel or a programmatic fallback that did the work.

### Manage tabs and the window

| Tool | Notes |
| --- | --- |
| `tabs_create` | Opens a tab owned by the agent and grouped by domain |
| `tabs_close` | Only for tabs the agent owns |
| `group_update` | Rename, recolour or collapse the agent's tab group |
| `resize_window` / `zoom` | Window size and page zoom, for layout-dependent work |

### Report to the person

| Tool | Notes |
| --- | --- |
| `update_plan` | The agent's steps in the panel, with `done`, `active`, `skipped` and `pending` states |

The person watches the plan and the action log in the side panel. The agent is not
a chat window, and the panel has no chat box.

---

## 3. The overlay

The overlay is how you know the agent is on a tab. It is injected into every tab
at `document_start`, because it has to be ready the instant the agent takes a tab
over, and it **starts hidden**. Only the service worker can show it, and only on
the tab the agent actually holds.

On screen it is four things:

- **A frame.** A 3 px border around the viewport in whale blue.
- **A veil.** A single tint that fades inward from the whole outline, corners
  included. It is one stroked rounded rectangle with a 26 px blur, not a stack of
  gradients, so there is nothing to sum where shapes meet and no seam at the
  corners.
- **A breathing rhythm.** Frame and veil fade together on a 3.4 s cycle, and only
  while the agent is `running`. Paused, confirming and disconnected states are
  still, because those are states where you have something to read or a decision
  to make. `prefers-reduced-motion` turns the motion off and keeps the tint.
- **A cursor.** A whale-blue arrow whose tip sits exactly on the coordinate the
  agent reported. Alignment is gated at five points across three zoom levels, to
  within 0.5 px.

The cursor carries a tooltip naming the action ("Click Sign in", "Scroll down
600 px", "Press Enter"), so the agent's behaviour is legible without reading the
panel.

On press it fires a **ripple** at the commanded point: a 14 px ring that expands
and fades over 460 ms. The ripple is also the measurable anchor, because its
centre is the click coordinate that the alignment gate checks.

Two rules the overlay follows:

- **It never intercepts input.** `pointer-events: none` throughout, so the page
  stays usable while the agent is watching.
- **It is never in the agent's screenshots.** The overlay is real DOM in the page,
  so a CDP capture would include it and the agent would reason about a page with
  its own border painted on it. `capture()` hides the overlay for exactly the
  duration of the shot and restores it in a `finally`. The gate proves it with
  pixels: the same page gives 473 overlay-blue colours in a raw screenshot and 0
  through `page_screenshot`.

Colour carries one meaning at a time:

| State | Colour | Meaning |
| --- | --- | --- |
| running | whale blue | the agent is working on this tab |
| confirm | amber | the agent needs your answer |
| paused | grey | you paused it |
| disconnected | red | the agent is gone from this tab |

---

## 4. The side panel

The panel is the place you watch and stop the agent. It is not a chat. It reads
the same state the overlay does, so the two cannot disagree about what is
happening.

- **Status.** A dot and one sentence, always consistent with each other.
- **Target.** The tab the agent holds, by title and id. `Use current tab` points
  the agent at the tab in front of you; `Release` lets go of it without ending the
  session. Adopting a tab the agent cannot drive, such as a browser internal page
  or the panel itself, is refused with a reason.
- **Group.** What is true about the tab's group, and who put it there.
- **Confirmation.** When a submit-shaped click needs your approval it asks here,
  with a summary of what is about to happen.
- **Plan.** The agent's steps, updating as it goes.
- **Recent actions.** Every action with its outcome. Failures are red and say the
  word, not just a coloured glyph.
- **Ask before.** Submit, send, pay and delete; and per-site grants.
- **Sites.** Origins the agent may touch, with the scope of each grant and a way to
  forget it.

Visually: flat surfaces, hairline dividers, Chrome's own neutrals (`#202124`,
`#3c4043`, `#e8eaed` in dark), so it reads as part of the browser rather than a
foreign panel. Every icon is inline SVG. No emoji, no gradients inside the panel,
no uppercase headings, and a gate reads every shipped file to keep it that way.

Keyboard: `Cmd/Ctrl+E` toggles the panel, `Cmd/Ctrl+Shift+E` stops the agent.

---

## 5. Tab ownership and grouping

Ownership is a fact the extension records, not an inference:

- A tab opened by `tabs_create` is owned.
- A tab opened by the agent's own click is owned. This covers every "new project"
  flow on the web, where a button calls `window.open` or a link opens a new tab.
  The evidence is narrow: the new tab's opener is the target tab, and the agent
  dispatched input in the last 5 seconds.
- A tab you opened is never owned, however the agent came to use it.

Consequences:

- Owned tabs are grouped by domain in an Agent group, so the work is separable
  from your tabs.
- `tabs_close` refuses anything not owned. Closing is the only irreversible action
  in the tool surface.
- The overlay only ever draws on the target tab. A tab you opened keeps no border,
  no badge and no cursor, even while the agent is working elsewhere.

---

## 6. Safety model

**The person sees what is happening.** The overlay is not optional and the agent
cannot turn it off. If the overlay cannot be drawn, the action is refused rather
than performed invisibly.

**Control is leased, per action.** The agent holds control for one action, not for
a session. Your own input yields it immediately: within 120 ms of a real pointer
move the lease is YIELDED, nothing further is dispatched, and the tool result says
`aborted` with the point it stopped at. The agent resumes on its own only after
you have been idle for 600 ms.

**Grants are per origin.** The agent only touches sites you have granted, for this
session or always. Chrome host access is declared globally because the debugger
needs it; the extension enforces the narrower rule.

**Fields you must type yourself.** Password, one-time-code and payment fields are
refused with `SENSITIVE_FIELD`. There is no override.

**Submit-shaped actions can require your answer.** `submitConfirm` is `always`,
`session` or `never`. Submit, send, pay and delete are detected from the element
and its form, and the confirmation names what it found.

**Every call is signed.** The daemon and the extension share an HMAC secret
provisioned once through a native messaging host. A local process without the
secret cannot drive the agent, and cannot unpause it either.

**Actions are logged.** Every action, refusal and abort goes to an audit log with
its outcome, and typed text is never written to it.

Details, including what the threat model does and does not cover, are in
[`docs/security-model.md`](docs/security-model.md).

---

## 7. Install and run

Two halves: the extension, which comes from the Chrome Web Store, and the daemon,
which has to be installed on the machine. A browser extension cannot install
software by itself and never will be able to: if it could, every malicious
extension could too. That is the one manual step, and it is one command.

Requirements: Chrome 136 or newer. Node 22 or newer, which Homebrew installs for
you on macOS.

### Homebrew (macOS)

```sh
brew tap vuvv-dev/chrome-agent-shell
brew trust vuvv-dev/chrome-agent-shell
brew install chrome-agent-shell
chrome-agent-shell-setup      # registers the native messaging host
chrome-agent-shell            # starts the daemon; leave it running
```

`brew trust` is not optional. Homebrew will not load a formula from a tap outside
the official set until you say you trust it, and without that line the install
stops with *Refusing to load formula from untrusted tap*.

`chrome-agent-shell-setup` is separate from `brew install` on purpose: it is the
only step that writes outside the Homebrew prefix, into each browser's
`NativeMessagingHosts` folder. `--dry-run` prints the paths first, `--uninstall`
removes them.

### From a clone (macOS and Linux)

```sh
git clone https://github.com/vuvv-dev/chrome-agent-shell
cd chrome-agent-shell
sh install.sh                 # native messaging host, for Chrome, Chromium, Edge, Brave
node daemon/mcp/server.mjs    # the MCP server and the loopback bridge
```

### Windows

There is no Homebrew on Windows, and Windows has no `NativeMessagingHosts` folder:
each browser reads a per-user **registry** value whose data is the path of a JSON
manifest. A PowerShell script does the same four steps the macOS installer does.

```powershell
winget install OpenJS.NodeJS.LTS     # if Node 22+ is not already installed
git clone https://github.com/vuvv-dev/chrome-agent-shell
cd chrome-agent-shell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

It writes a launcher to `%LOCALAPPDATA%\chrome-agent-shell\native-host.cmd`, writes
the manifest beside it, and registers it for Chrome, Chromium, Edge and Brave.
`-DryRun` prints every path first; `-Uninstall` removes the registry values.

**Not verified on Windows.** The registry keys and the manifest shape are asserted by
unit tests, but no one has run this on a Windows machine. See
[Known limitations](#10-known-limitations).

### Then

Restart Chrome so it re-reads the host registrations, open the side panel with
`Cmd/Ctrl+E`, and press **Check again**.

The daemon does not need a terminal of its own. The native messaging host is the one
program Chrome will launch, and it starts the daemon on demand, detached, when the
extension asks and nothing is serving. That is the difference between "installed"
and "usable": before this, `brew install` left you with a panel that said *No agent
connected* and no hint that a second program had to be run by hand.

Running `chrome-agent-shell` yourself still works and is the right choice when you
want the daemon's log in front of you.

The extension connects through the native host, so there is no secret to paste.
Until the daemon runs, the extension still opens and shows its panel; it simply has
no agent to drive it.

To load the extension from source instead of the store:

```sh
node scripts/build.mjs               # dist/chrome-agent-shell-<version>.zip
```

Then `chrome://extensions`, enable Developer mode, **Load unpacked**, and point it
at `extension/`.

The first run on a real profile with real logins is checked against
[`docs/first-run.md`](docs/first-run.md).

Uninstall: `chrome-agent-shell-setup --uninstall`, `brew uninstall chrome-agent-shell`,
then remove the extension from Chrome.

---

## 8. The daemon and the bridge

```
agent  --stdio-->  daemon/mcp/server.mjs   (MCP tools)
                        |
                        | signed HTTP on 127.0.0.1
                        v
                   extension service worker  --CDP-->  the tab
```

- `daemon/bridge.mjs` is a loopback HTTP bridge. Requests carry a nonce, a
  timestamp and an HMAC over the body. A foreign `Origin` is refused before
  credentials are even checked.
- The extension long-polls the bridge for jobs, so no inbound port is opened to
  the extension.
- `daemon/native-host.mjs` is the Chrome native messaging host, used once at
  install time to hand the extension its secret.
- The daemon has its own kill switch, driven by the panel's Pause button. Pause
  holds even if the extension's service worker is wedged.

Protocol details: [`daemon/README.md`](daemon/README.md).

---

## 9. Verification

```sh
npm test            # 66 unit tests
npm run test:gates  # 124 end-to-end gates, Chrome for Testing
npm run test:stable # the same gates against your stable Chrome
```

The gates run headless by default so a run does not steal focus. The one
exception drives the real OS pointer and needs a real window, so it raises its own
window first and asserts the pointer reached the page before judging the result.

The gates assert evidence rather than the absence of exceptions:

- The screenshot gate decodes the PNG, and has a control: a raw screenshot of the
  same page must contain overlay colours, or the gate proves nothing.
- The style gate reads every shipped file, and was verified by adding an emoji and
  watching it fail.
- The bridge gate reads the tool to function map from source and checks every
  entry point's signature.
- The veil gate compares a corner pixel against an edge pixel at the same depth, so
  a stacked tint fails it.

What has been measured is recorded in
[`docs/stable-verification.md`](docs/stable-verification.md), including the failures
found by running against a real profile.

---

## 10. Known limitations

These are real and unfixed. They are listed here rather than discovered later.

- **The debugger banner.** Chrome shows "an extension started debugging this
  browser" while an attachment exists. The extension releases attachments it no
  longer needs on a 30 s reconcile, so the banner clears when the agent is idle,
  but it is Chrome's notice and cannot be suppressed.
- **Service worker wake-up.** After the MV3 worker sleeps, the first call can take
  up to about 30 s to be picked up, because that is the minimum alarm period.
  Options are discussed in `docs/stable-verification.md`.
- **The stable-channel run is older than the current code.** The full suite last
  ran green on stable 159 at 119 gates, before the panel redesign. Both channels are
  green at the count in [Verification](#9-verification).
- **`page_type` inserts at the caret by default.** Pass `replace: true` to clear the
  field first; that is what a "fill this field" task usually means. Without it, typing
  into a pre-filled input appends, which is right by the letter and wrong in practice.
  The replace path deletes with Backspace through CDP instead of selecting, because a
  selection made from the content script does not reach the renderer that types:
  measured on Wikipedia, both `commands: ['selectAll']` and a page-side
  `input.select()` reported success and left the old value in place.
- **Gates use a throwaway profile.** They prove the extension works without your
  logins, your 40 tabs and your sites' CSP. The first real run is a manual step.
- **Single display.** Nothing has been verified on a second monitor at a different
  device pixel ratio.
- **Windows is untested.** `scripts/install-windows.ps1` and the registry registrations
  have never been executed on Windows. The keys, the manifest shape and the script's
  copy of the keys are covered by unit tests, so a typo would be caught, but nothing
  here proves that Chrome launches the host on a real Windows machine.

---

## Documentation

| File | Contents |
| --- | --- |
| [`docs/first-run.md`](docs/first-run.md) | Checklist for the first real run |
| [`docs/security-model.md`](docs/security-model.md) | Threat model and what is enforced where |
| [`docs/stable-verification.md`](docs/stable-verification.md) | Measurements, including the failures |
| [`docs/parity-with-claude-in-chrome.md`](docs/parity-with-claude-in-chrome.md) | Feature comparison |
| [`docs/b3-diagnosis.md`](docs/b3-diagnosis.md) | Why DOM-level clicking fails on real sites |
| [`docs/agent-compatibility.md`](docs/agent-compatibility.md) | Which MCP clients work, and how |
| [`docs/release.md`](docs/release.md) | Build and release steps |
| [`daemon/README.md`](daemon/README.md) | Bridge protocol |

## Licence

AGPL-3.0-only. See [LICENSE](LICENSE).

In plain terms: you may use, modify and redistribute this, including commercially.
If you run a modified version as a network service, you must publish your changes.
That last clause is the point here. This extension holds `debugger` access to
someone's browser; a modified fork that keeps its changes secret could quietly
stop drawing the overlay, and "the person can always see what the agent is doing"
would stop being true without anyone being able to check.
