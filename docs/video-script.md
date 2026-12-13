# Video script: watching an agent use your real browser

90 seconds. The subject is the **work on the page**, not which agent is driving. One
agent, one task, one take per section.

The claim to prove: **you can see every move, and you can stop it.**

## Before you record

- Chrome with the extension loaded, on a site you are **logged in** to. That is the
  whole argument: this is your browser, not a clean one.
- The daemon running. `browser-agent-shell` if you want its log visible; otherwise the
  native host has already started it.
- Recorder set to the whole screen. The page, the overlay and the panel must be in
  frame together. Do not crop to the page; the panel is half the point.
- Pick a task with a **visible result**: a field gets filled, a heading changes, a
  search returns something. "The agent clicked a button" shows nothing afterwards.

## The task to give it

Something with four or five distinct actions, so the viewer sees several different
cursor positions and tooltips:

> On this page, search for "wireless headphones", then scroll down about 300 pixels and
> tell me what section is at the top.

Why this one: typing, a click, a scroll and a read. Each draws a different tooltip on
the cursor, so the overlay demonstrates itself.

## Shot list

### 0:00 - 0:06 · Open on the page, not the tool

**Screen:** the site, you logged in, scrolled to a normal position.

**Say:**
> This is my browser. My logins, my session, the tab I already had open. Not a headless
> browser with an empty profile.

### 0:06 - 0:12 · The panel, and what "connected" means

**Do:** `Cmd/Ctrl+E`. Panel appears, reading **Agent connected**.

**Say:**
> This panel is where the agent is watched and stopped. Right now it is connected and
> idle.

### 0:12 - 0:55 · The work, nothing cut out

**Do:** give the agent the task. Keep it in real time.

**What the viewer must see, in order:**

1. **The tab gets a blue frame** and the badge *Agent is controlling this tab*. That
   badge is the moment ownership changes.
2. **The cursor glides** to the search field. The tooltip reads *Type 19 chars*. It
   names the action before doing it.
3. **A ripple** at the click, then the text appears in the field.
4. **The cursor moves** to the search button, tooltip *Click Search*, ripple, page
   updates.
5. **The cursor scrolls** the page, tooltip *Scroll down 300px*.
6. **The panel's Recent actions** fills with one row per action, each with its outcome.

**Say, while it happens (do not talk over the interesting parts):**
> Watch the cursor. Before it does anything it tells me what it is about to do. Those
> ripples are the clicks, drawn exactly where they land. Every one of those actions is
> also in the panel, with the outcome.

**If the page takes a moment to load, leave the pause in.** A cut there reads as
"something went wrong and was hidden".

### 0:55 - 1:10 · Stop it mid-action

**Do:** while the agent is doing something slow, move your own mouse across the page.

**What the viewer sees:** the overlay stops, the cursor stops, the panel says the agent
stopped.

**Say:**
> That is my hand on the mouse. The agent stopped within about a tenth of a second and
> told me where it stopped. It does not keep going. My input always wins.

### 1:10 - 1:20 · The refusal

**Do:** point it at a password field on a sign-in page.

**Say:**
> It will not type passwords, one-time codes or card numbers. Those fields are refused
> outright, and there is no setting to turn that off. I type those myself.

### 1:20 - 1:30 · Close

**Screen:** the panel, then the repo page.

**Say:**
> Open source, AGPL, macOS and Windows, running in the browser you already have open.
> Link in the comments. If you point it at a site and it does something wrong, tell me:
> that is the feedback I actually need.

## Recording notes

- **Do not speed up the agent.** It is slow enough to watch on purpose.
- **Do not hide the panel.** It is what proves the overlay is not decoration.
- **Do not use a blank test page.** Use a site with a login, because that is the argument.
- **Leave a recovered mistake in** if one happens. A perfect run looks staged; a
  recovered one looks like software.

## Do not claim

- That it is safer than a headless browser in general. Claim the specific thing: the
  person can see it and stop it.
- That it works on every site. Chrome blocks every extension from the Web Store, and
  some sites fight automation.
- Anything about Windows beyond "there is an installer". It has not run on a real
  Windows machine.
