# Release

Two ways to install. The first is recommended for now, and the second is
documented because it is the one with real risk.

## 1. Unpacked — recommended for this version

```sh
node scripts/build.mjs          # writes dist/browser-agent-shell-<version>.zip + sha256
```

Or load the directory directly, without building:

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → choose the `extension/` directory in this repo.
3. The extension ID is fixed by `key` in `manifest.json`, so reloading after an
   update does not lose the grants or settings.
4. After editing extension code: press the reload arrow on the extension card.
   Tabs that were already open need a refresh to pick up a new content script.

Limits that are real and not fixable in documentation:

- Chrome 137+ **ignores `--load-extension`** from the command line. On Chrome
  159.0.8154.58 the flag was verified to be ignored with and without
  `--disable-features=DisableLoadExtensionCommandLineSwitch`. The test harness
  therefore loads the extension over CDP (`Extensions.loadUnpacked`), and a
  person loads it by hand once. See `docs/stable-verification.md`.
- Chrome shows an infobar while an extension holds the debugger on a tab. It
  cannot be suppressed; the panel says so.

## 2. Chrome Web Store — possible, with a stated risk

The extension declares `debugger` and `<all_urls>`. Both are high-scrutiny
permissions, and the combination is the reason CLAUDE-like tools are usually
distributed outside the store.

If submission is attempted:

- The zip contains only `extension/` (20 files, no tests, no plans, no daemon).
  `scripts/build.mjs` refuses to build if the manifest is invalid or a named file
  is missing.
- Justify each permission in the listing: `debugger` for trusted input and
  screenshots, `<all_urls>` because the agent must be able to work on whatever tab
  the user points it at, `nativeMessaging` to reach the local daemon.
- Reviewers may reject it. **If it is rejected, go back to option 1. Do not
  remove permissions to get through review** — without `debugger` the product does
  not exist, and without `<all_urls>` it cannot work on the user's actual tabs.

## What ships, and what does not

Permissions beyond the original ten, each with its reason:

| Permission | Why | Reversible how |
| --- | --- | --- |
| `contextMenus` | two right-click entries that only record a request and open the panel | remove the two `create` calls |
| `notifications` | a queued confirmation is invisible when the panel is closed; rate-limited to one per 30 s | remove the call in `requestConfirm` |

| Included | Excluded, on purpose |
| --- | --- |
| `manifest.json` | `tests/` — a harness in the bundle is noise for a reviewer |
| `src/*.js`, `src/*.css`, `src/*.html` | `plans/`, `docs/` — internal |
| `src/overlay.css` (web-accessible) | `daemon/` — a separate local process |
| `media/icon128.png`, `src/commands.js`, `src/notify.js`, `src/dialog.js`, `src/console.js`, `src/find.js` | `scripts/` — build and diagnosis tooling |
| | `src/install-host.mjs` — a Node CLI that can never run in a browser |

`dist/build.json` records the version, byte size, SHA-256 and the exact file list
of the build.

## Native messaging host

`extension/src/install-host.mjs` generates host manifests for Chrome, Chromium,
Edge and Brave, with `allowed_origins` containing exactly one extension ID
(derived from the manifest `key`, so it is stable across installs).

```sh
node extension/src/install-host.mjs --dry-run       # print what would be written
```

The host executable exists: `daemon/native-host.mjs`. It answers one request —
"where is the daemon?" — by reading `~/.browser-agent-shell/session.json`, which the
daemon writes with mode 0600. The secret therefore travels from daemon to extension
through a file only the user can read, never through a shell or a chat message.

Install it once:

```sh
sh scripts/install-native-host.sh --dry-run   # print what would be written
sh scripts/install-native-host.sh             # write the four manifests
```

Verified without a browser in `tests/unit/native-host.test.mjs` (9 tests): framing,
0600 permissions, refusal when the daemon is not running, refusal when the session
is stale, and stdout carrying exactly one framed message. The one thing those tests
cannot cover is Chrome actually launching the host — that is a first-run step on a
real machine.

## Uninstall

```sh
sh scripts/uninstall.sh --dry-run    # list exactly what would be removed
sh scripts/uninstall.sh              # remove it
```

Removes native host manifests for four browsers (macOS and Linux paths), `dist/`,
the stable test profile, and the audit log. It never touches the user's profile,
tabs, or this repository. Extension storage is cleared by removing the extension
in `chrome://extensions`.
