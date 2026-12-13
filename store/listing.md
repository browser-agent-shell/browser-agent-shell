# Chrome Web Store submission sheet

Everything below is ready to paste. The one thing that cannot be automated is the
submission itself: Chrome refuses to let any extension script the Web Store, so the
form has to be filled by the person who owns the account.

## Upload

`dist/browser-agent-shell-0.0.4.zip`

## Name

Browser Agent Shell

## Short description (max 132 characters)

An AI agent that drives your own browser, with a visible overlay you can see and stop.
Needs a local daemon.

107 characters, limit is 132.

## Detailed description

Browser Agent Shell lets an AI agent work inside the browser you already use: your
profile, your logins, your tabs. There is no separate browser, no cookie export and no
second login.

You always see what it is doing. The tab it controls gets a blue frame, a soft tint at
the edges, and a cursor showing exactly where it is about to click. A side panel lists
every action with its outcome. If you touch the page yourself, the agent stops within
about a tenth of a second and says where it stopped.

What it can do

- Read a page: elements, text, frames, console output, screenshots.
- Act on it: click, type, drag, scroll, press keys, answer dialogs. Input goes through
  Chrome's own input pipeline, so canvas apps and single-page applications respond the
  way they do to a person.
- Manage tabs it opened, grouped by domain in a tab group of its own.

What it refuses

- Typing passwords, one-time codes or card numbers. No override exists.
- Touching a site you have not granted, for this session or permanently.
- Closing a tab it did not open.
- Acting at all while you have paused it, or while it cannot draw its overlay.

You need a small local daemon. A browser extension is not allowed to install software
on your machine, and should not be, so one command puts the daemon in place. Until it
runs, the extension shows "No agent connected" and the panel explains the three steps.

Install command: https://github.com/browser-agent-shell/browser-agent-shell#7-install-and-run

## Category

Developer Tools

## Language

English

## Screenshot

`store/screenshot-1-1280x800.png` (1280x800, exactly what the store asks for)

## Store icon

`extension/media/icon128.png` (128x128)

## Permission justifications

The store asks one field per permission. Text below.

### debugger

Trusted input and screenshots. Chrome's extension APIs can synthesise DOM events, but
modern sites ignore them: canvas applications do not draw and single-page apps do not
update. Reading and acting through the debugger protocol is the only way an agent can
work the way a person does. The extension draws a visible overlay on any tab it holds,
so the person can always see that it is being controlled and stop it.

### host_permissions: <all_urls>

The agent has to work on whatever tab the person points it at, on any site, because the
person chooses the task and the site. Access is still gated inside the extension by its
own per-origin grant system: the agent cannot touch an origin until the person allows
it, for this session or permanently, and any grant can be revoked from the panel.

### nativeMessaging

To reach a local daemon on the same machine, which is what talks to the person's AI
agent. The extension cannot install it, and does not try to. The bridge listens on
loopback only and every request carries an HMAC signature; a local program without the
secret cannot drive the agent.

### tabs, tabGroups

To list open tabs, and to put the tabs the agent opened into a group of its own, so the
agent's work is separable from the person's. The extension never moves a tab the
person opened into that group.

### sidePanel

The panel is the place the person watches and stops the agent. It is not a chat.

### storage

To remember the tab the agent is pointed at, per-origin grants, and the action log
across service worker restarts.

### scripting

To inject the overlay content script into a tab on demand, for tabs that were open
before the extension was installed or reloaded.

### alarms

MV3 service workers are suspended by Chrome; an alarm brings the bridge poll back
without waiting for the person to interact.

### activeTab, webNavigation

activeTab for the one-time grant when the person explicitly points the agent at the tab
in front of them. webNavigation to know when a page finished loading before acting on
it.

### contextMenus, notifications

Two right-click entries that only open the panel with a note, and a desktop
notification when a confirmation is waiting and the panel is closed. The notification is
rate-limited to one per 30 seconds.

## Privacy practices

- Does the extension collect user data? **No.** It sends nothing to any server. The
  only network traffic is loopback HTTP to the daemon on the same machine.
- Is data sold or transferred to third parties? **No.**
- Is data used for purposes unrelated to the extension's purpose? **No.**
- Is data used to determine creditworthiness? **No.**
- Single purpose: an AI agent drives the person's own browser, visibly.

## What to expect from review

`debugger` plus `<all_urls>` is the pairing reviewers scrutinise most. If it is
rejected, do not remove the permissions to get through: without `debugger` the product
does not exist, and without `<all_urls>` it cannot work on the person's real tabs.
`docs/release.md` records this decision from before the submission was attempted.
