# Browser Agent Shell

![The agent working in a real tab: a frame and badge on the page, a cursor on the field it is about to type into, and the side panel listing what it has done](docs/images/hero.png)

An AI agent that drives **your own browser**: your profile, your logins, your tabs. A blue
frame and a cursor show every move, and your own mouse always takes control back.

Not a headless browser, not a separate profile. No cookie export, no Playwright session,
no re-login. The agent works in the window you already have open, and the browser shows its
own "started debugging this browser" notice while that is true.

---

## Install

Two halves: the extension, and a daemon on your machine. A browser extension cannot
install software by itself and never will be able to, because if it could then every
malicious extension could too. So the daemon is the one manual step, and it is one
command.

Requirements: a Chromium-based browser at version 136 or newer (Chrome, Edge, Brave or
Chromium), and Node 22 or newer. On macOS the formula installs Node for you.

**macOS**

```sh
brew tap browser-agent-shell/browser-agent-shell
brew trust browser-agent-shell/browser-agent-shell
brew install browser-agent-shell
browser-agent-shell-setup      # registers the native messaging host
```

The doubled name is not a typo: `brew tap <org>/<repo>` drops the `homebrew-` prefix, so
the tap repo `browser-agent-shell/homebrew-browser-agent-shell` is tapped as
`browser-agent-shell/browser-agent-shell`.

`brew trust` is not optional: Homebrew refuses to load a formula from a tap outside the
official set, and without that line the install stops with *Refusing to load formula from
untrusted tap*.

**Windows**

```powershell
winget install OpenJS.NodeJS.LTS     # if Node 22+ is not already installed
git clone https://github.com/browser-agent-shell/browser-agent-shell
cd browser-agent-shell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

Windows has no `NativeMessagingHosts` folder; each browser reads a per-user registry
value instead, and the script writes that. `-DryRun` prints every path first.

**Linux, or anything without a package manager**

```sh
git clone https://github.com/browser-agent-shell/browser-agent-shell
cd browser-agent-shell
sh install.sh
```

**Then:** install the extension from this repository's
[releases](https://github.com/browser-agent-shell/browser-agent-shell/releases)
(`chrome://extensions` then **Load unpacked**), restart the browser so it re-reads the host
registrations, and open the side panel with `Cmd/Ctrl+E`. Press **Check again**.

The daemon does not need a terminal of its own. The native messaging host is the one
program the browser will launch, and it starts the daemon on demand when nothing is
serving.

Until the daemon runs, the extension still opens and shows its panel. It simply has no
agent to drive it, and says so.

**Building the extension yourself**

```sh
node scripts/build.mjs      # dist/browser-agent-shell-<version>.zip
```

Then `chrome://extensions`, Developer mode on, **Load unpacked**, pointing at the
unzipped folder or at `extension/`.

**Uninstall**

```sh
browser-agent-shell-setup --uninstall
brew uninstall browser-agent-shell
rm -rf ~/.browser-agent-shell     # the pairing secret and session file
```

Then remove the extension from your browser. From a clone, `sh install.sh --uninstall`
instead of the first two lines.

The first run on a real profile, with your own logins, is checked against
[`docs/first-run.md`](docs/first-run.md).

---

## What you see while it works

Two surfaces, one state. The overlay reads from the same place the panel does, so they
cannot disagree about what the agent is doing.

### On the page

The overlay is injected into every tab at `document_start`, because it has to be ready the
instant the agent takes a tab over, and it **starts hidden**. Only the service worker can
show it, and only on the tab the agent actually holds.

![The badge naming which tab is controlled, and the cursor sitting on the field it is about to type into](docs/images/overlay-detail.png)

Four things, on screen:

- **A frame.** A 3 px border around the viewport in whale blue.
- **A veil.** A single tint that fades inward from the whole outline, corners included.
  One stroked rounded rectangle with a 26 px blur, not a stack of gradients, so there is
  nothing to sum where shapes meet and no seam at the corners.
- **A breathing rhythm.** Frame and veil fade together on a 3.4 s cycle, and only while the
  agent is `running`. Paused, confirming and disconnected states are still, because those
  are states where you have something to read or a decision to make.
  `prefers-reduced-motion` turns the motion off and keeps the tint.
- **A cursor.** A whale-blue arrow whose tip sits exactly on the coordinate the agent
  reported. Alignment is gated at five points across three zoom levels, to within 0.5 px.

The cursor carries a tooltip naming the action ("Click Sign in", "Scroll down 600 px",
"Press Enter"), so the agent's behaviour is legible without reading the panel. On press it
fires a **ripple** at the commanded point: a 14 px ring that expands and fades over 460 ms.
The ripple is also the measurable anchor, because its centre is the click coordinate the
alignment gate checks.

Two rules it follows:

- **It never intercepts input.** `pointer-events: none` throughout, so the page stays
  usable while the agent is watching.
- **It is never in the agent's screenshots.** The overlay is real DOM in the page, so a CDP
  capture would include it and the agent would reason about a page with its own border
  painted on it. `capture()` hides the overlay for exactly the duration of the shot and
  restores it in a `finally`. The gate proves it with pixels: the same page gives 473
  overlay-blue colours in a raw screenshot and 0 through `page_screenshot`.

Colour carries one meaning at a time:

| State | Colour | Meaning |
| --- | --- | --- |
| running | whale blue | the agent is working on this tab |
| confirm | amber | the agent needs your answer |
| paused | grey | you paused it |
| disconnected | red | the agent is gone from this tab |

### In the panel

<img src="docs/images/panel.png" alt="The side panel: connected and idle, the target tab, the agent's plan, and each recent action with its outcome" width="400">

The panel is where you watch and stop the agent. It is not a chat.

- **Status.** A dot and one sentence, always consistent with each other.
- **Target.** The tab the agent holds, by title and id. `Use current tab` points the agent
  at the tab in front of you; `Release` lets go of it without ending the session. Adopting
  a tab the agent cannot drive, such as a browser internal page or the panel itself, is
  refused with a reason.
- **Group.** What is true about the tab's group, and who put it there.
- **Confirmation.** When a submit-shaped click needs your approval it asks here, with a
  summary of what is about to happen.
- **Plan.** The agent's steps, updating as it goes.
- **Recent actions.** Every action with its outcome. Failures are red and say the word, not
  just a coloured glyph.
- **Ask before.** Submit, send, pay and delete; and per-site grants.
- **Sites.** Origins the agent may touch, with the scope of each grant and a way to forget
  it.

Flat surfaces and hairline dividers, in the neutrals the browser already uses (`#202124`,
`#3c4043`, `#e8eaed` in dark), so it reads as part of the browser rather than a foreign
panel. Every icon is inline SVG. No emoji, no gradients, no uppercase headings, and a gate
reads every shipped file to keep it that way.

Keyboard: `Cmd/Ctrl+E` toggles the panel, `Cmd/Ctrl+Shift+E` stops the agent.

---

## What the agent can do

36 tools, in four groups. Everything below is implemented and gated; the tool
schemas live in [`shared/mcp-tools.mjs`](shared/mcp-tools.mjs).

### Read the page

| Tool | What it does |
| --- | --- |
| `tabs_list` | Open tabs, with ownership, group and which one is the target |
| `page_snapshot` | Interactive elements with `[eN]` refs, boxes, roles, names. `maxDepth` 5 to 300 |
| `page_get_text` | Page text as the person sees it, from the content region (or the whole page with `scope: "body"`), read in pieces with `offset`/`nextOffset`; never field values |
| `page_find` | Locate elements by name, returning refs and boxes |
| `page_frames` | Frame tree, for content inside iframes |
| `page_screenshot` | PNG of the viewport, a clipped element, or the whole page with `fullPage` |
| `page_pdf` | Renders the page to PDF |
| `page_console` | Console messages the page logged |
| `page_cursor_position` | Where the overlay cursor is, and what is under it |
| `page_wait_for` | Waits for a selector, text, network quiet or a navigation, with a ceiling |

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
| `page_auth` | Answers an HTTP basic-auth challenge, which no click can reach |
| `page_permission` | Says plainly that a site permission cannot be granted from here |
| `page_batch` | Several actions in one call, with the same checks per action |
| `page_select` | Picks an option in a `select` by value, label, list or index; options are listed in the snapshot |
| `page_clipboard` | Reads or writes the page's clipboard; reads come back wrapped as untrusted |
| `page_upload` | Attaches local files to a file input, without an OS picker. Refuses credential paths |
| `page_drop_files` | Drops files on an element that accepts a drop but has no file input |
| `page_download` | Clicks a download and reports the filename, bytes and completion the browser reports |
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
| `tabs_focus` | Brings a tab and its window to the front, so the person can watch |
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

## What keeps you in control

Seven mechanisms. The first two are the ones you will notice; the rest are why you can
leave it running while you do something else.

**The person sees what is happening.** The overlay is not optional and the agent cannot
turn it off. If the overlay cannot be drawn, the action is refused rather than performed
invisibly.

**Control is leased, per action.** The agent holds control for one action, not for a
session. Your own input yields it immediately: within 120 ms of a real pointer move the
lease is YIELDED, nothing further is dispatched, and the tool result says `aborted` with
the point it stopped at. The agent resumes on its own only after you have been idle for
600 ms.

**Grants are per origin.** The agent only touches sites you have granted, for this session
or always. Host access is declared globally because the debugger needs it; the
extension enforces the narrower rule.

**Fields you must type yourself.** Password, one-time-code and payment fields are refused
with `SENSITIVE_FIELD`. There is no override.

**Submit-shaped actions can require your answer.** `submitConfirm` is `always`, `session`
or `never`. Submit, send, pay and delete are detected from the element and its form, and
the confirmation names what it found.

**Every call is signed.** The daemon and the extension share an HMAC secret provisioned
once through a native messaging host. A local process without the secret cannot drive the
agent, and cannot unpause it either.

**Actions are logged.** Every action, refusal and abort goes to an audit log with its
outcome, and typed text is never written to it.

Details, including what the threat model does and does not cover, are in
[`docs/security-model.md`](docs/security-model.md).

---

## Tab ownership and grouping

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

## Why the architecture is what it is

One constraint decides everything else.

Since Chromium 136, `--remote-debugging-port` and `--remote-debugging-pipe` are ignored
for the default profile, in every browser built on it. This is deliberate hardening
against cookie and session theft, and it is why Playwright and Puppeteer cannot attach to
the browser you use: they have to launch their own profile, which means starting without
your sessions.

So the control layer cannot live outside the browser. It lives inside an MV3 extension,
which gets CDP through `chrome.debugger` without a port and without a relaunch.

That choice then forces the rest:

- **Input goes through the browser, not the DOM.** `Input.dispatchMouseEvent` produces
  events with `isTrusted: true`. An `element.click()` does not, and modern apps ignore
  those: canvases do not draw, menus do not open. Everything that acts goes through CDP.
- **Reading goes through the DOM.** A snapshot walk is far cheaper and more precise than a
  screenshot for text. Screenshots exist as the second way to look, for canvas apps and
  layouts where the walk returns little.
- **The agent needs its own pointer.** The person's mouse and the agent's mouse are two
  independent sources that overlap. Measured: 90 CDP moves reported `buttons: 1`, 10 real
  OS moves reported `buttons: 0`. Without arbitration the agent's own drags get cancelled
  by the person's hand resting on the mouse.

The full diagnosis, including the failures that shaped it, is in
[`docs/b3-diagnosis.md`](docs/b3-diagnosis.md) and
[`docs/claude-bundle-analysis.md`](docs/claude-bundle-analysis.md).

---

## The daemon and the bridge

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
- `daemon/native-host.mjs` is the native messaging host, used once at
  install time to hand the extension its secret.
- The daemon has its own kill switch, driven by the panel's Pause button. Pause
  holds even if the extension's service worker is wedged.

Protocol details: [`daemon/README.md`](daemon/README.md).

---

## Verification

```sh
npm test            # 85 unit tests
npm run test:gates  # 134 end-to-end gates, Chrome for Testing
npm run test:stable # the same gates against your stable browser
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

## Known limitations

These are real and unfixed. They are listed here rather than discovered later.

- **The debugger banner.** The browser shows "an extension started debugging this
  browser" while an attachment exists. The extension releases attachments it no
  longer needs on a 30 s reconcile, so the banner clears when the agent is idle,
  but it is the browser's notice and cannot be suppressed.
- **Service worker wake-up.** After the MV3 worker sleeps, the first call can take
  up to about 30 s to be picked up, because that is the minimum alarm period.
  Options are discussed in `docs/stable-verification.md`.
- **One gate has flaked twice.** `G-Truthful 2` failed in one stable run and passed on
  two re-runs, and on its own every time. It looks like order-dependent state in the
  harness rather than a product bug, and it has not been root-caused.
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
  here proves that the browser launches the host on a real Windows machine.

---

## Documentation

| File | Contents |
| --- | --- |
| [`docs/first-run.md`](docs/first-run.md) | Checklist for the first real run |
| [`docs/security-model.md`](docs/security-model.md) | Threat model and what is enforced where |
| [`docs/privacy-policy.md`](docs/privacy-policy.md) | Privacy policy and terms of use (also in the panel footer) |
| [`docs/stable-verification.md`](docs/stable-verification.md) | Measurements, including the failures |
| [`docs/parity-with-claude-in-chrome.md`](docs/parity-with-claude-in-chrome.md) | Feature comparison |
| [`docs/b3-diagnosis.md`](docs/b3-diagnosis.md) | Why DOM-level clicking fails on real sites |
| [`docs/agent-compatibility.md`](docs/agent-compatibility.md) | Which MCP clients work, and how |
| [`docs/release.md`](docs/release.md) | Build and release steps |
| [`daemon/README.md`](daemon/README.md) | Bridge protocol |

## Licence

AGPL-3.0-only. See [LICENSE](LICENSE).

In plain terms: you may use, modify and redistribute this, including commercially. If you
run a modified version as a network service, you must publish your changes. That last
clause is the point here. This extension holds debugger access to someone's browser; a
modified fork that kept its changes secret could quietly stop drawing the overlay, and
"the person can always see what the agent is doing" would stop being true without anyone
being able to check.
