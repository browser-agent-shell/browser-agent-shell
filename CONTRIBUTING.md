# Contributing

## Every pull request names the issue it resolves

A pull request must contain a closing reference in its description or title:

```
Closes #12
Fixes #12
Resolves #12
```

The `linked-issue` check enforces this and fails with an explanation if the
reference is missing, points at nothing, or points at another pull request.

**Exempt:** the repository owner and bots. A maintainer filing an issue against
themselves before every commit is paperwork without information, and automated
pull requests carry their own record.

### Why this rule exists

A pull request with no issue is a change nobody asked for. There is no record of
which problem it solves, why this was the chosen solution, or what "done" means.
Review becomes guesswork, and a year later nobody can tell whether reverting it
would break something someone needed. The issue is the cheap part; it is the pull
request that is expensive to review twice.

It also means a rejected pull request is not wasted work: the issue stays, with
the discussion of why this approach did not fit.

## What a good issue contains

- **What you were doing** when it went wrong, in your own words.
- **What happened**, and **what you expected** instead.
- If it is a bug in the extension: the Chrome version, and whether it reproduces
  in a fresh profile. `chrome://extensions` shows the version; the panel's Recent
  actions list shows what the agent actually did.
- For a feature: the situation that made you want it. "I want X" is much harder
  to evaluate than "when I do Y, I have to Z by hand".

## Before you open a pull request

```sh
npm test            # unit tests
npm run test:gates  # end-to-end gates, headless
```

Both must pass. If a gate fails and you believe the gate is wrong, say so in the
pull request and explain what it is measuring incorrectly; do not weaken an
assertion to get green.

## Code expectations

- **Comments explain why, not what.** The code already says what it does. Write
  the measurement, the failure it prevents, or the reason the obvious approach
  was wrong.
- **A test for each behaviour you fix.** The gates in `tests/e2e/` are organised
  around reported failures, one file per class of bug; add to the matching file.
- **No emoji, no long dashes** in source or in comments. A style gate reads every
  shipped file and enforces it (`tests/e2e/panel-style.spec.mjs`). This is a
  project rule, not a suggestion.
- **Match the surrounding style.** Two-space indent, semicolons, single quotes in
  JavaScript. The files are consistent enough to copy from.

## Scope

Pull requests that widen the tool surface are reviewed against one question:
**does the person still see and control what the agent does?** Anything that lets
the agent act without the overlay, without a grant, or without a lease loses that
argument, however convenient it is.

## Reporting a security problem

Do not open an issue. See [SECURITY.md](SECURITY.md).
