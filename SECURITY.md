# Security policy

## Reporting a vulnerability

Report privately, through GitHub's
[private advisory form](https://github.com/browser-agent-shell/browser-agent-shell/security/advisories/new).
Please do not open a public issue for a security problem.

Include what you did, what happened, and what you think an attacker could achieve.
A proof of concept is welcome but not required: a clear description of the
mechanism is more useful than a crash.

## What is in scope

The threat model here is narrow and specific. What matters:

- **Bypassing the overlay.** Any way to make the agent act on a tab without the
  person being able to see it is happening.
- **Bypassing a grant.** Any way to reach an origin the person did not allow.
- **Bypassing the lease.** Any way for the agent to keep acting after the person
  took control of the mouse or keyboard.
- **Reading or writing a sensitive field.** Password, one-time-code and payment
  inputs are meant to be refused with no override.
- **Forging a bridge request.** The daemon and the extension sign every call; a
  local process without the secret must not be able to drive the agent, or
  unpause it.
- **Escaping the extension's own page.** The overlay lives in a closed shadow root
  on the page; a page script must not be able to reach it, restyle it, or read it.

## What is out of scope

- **The agent itself.** It is instructed by whatever MCP client you connect. A
  prompt injection inside a page is an attack on that agent, not on this
  extension; the extension's job is to keep the person in control regardless,
  which is what the overlay, the grants and the lease are for.
- **Chrome's own debugging notice.** The "started debugging this browser" banner
  cannot be suppressed. That is Chrome working as intended.
- **Anything requiring an already-compromised machine.** If an attacker can run
  code as you, they can read `~/.browser-agent-shell/` and the secret with it.
  That is a boundary this project cannot move.
- **Sites you granted.** Once you allow an origin, the agent may act there as you.

## What to expect

An acknowledgement within a few days. If the report is valid, a fix and a
coordinated disclosure: you get credit unless you prefer otherwise.
