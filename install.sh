#!/bin/sh
# Install what browser-agent-shell needs on this machine.
#
# What this does, in full, and nothing else:
#
#   1. checks that Node 22 or newer exists, and stops with a clear message if not
#   2. writes ~/.browser-agent-shell/native-host.sh, an absolute-path launcher Chrome
#      can exec (Chrome gives a native host a minimal PATH, so `node` alone is not
#      enough)
#   3. registers that launcher as a native messaging host for Chrome, Chromium, Edge
#      and Brave, each allowing exactly one extension id
#
# It does not touch your Chrome profile, your tabs, your bookmarks, or any file
# outside ~/.browser-agent-shell and the browsers' NativeMessagingHosts folders.
#
# The pairing secret is not made here. The daemon writes it on first start, into
# ~/.browser-agent-shell/session.json with mode 0600, and the native host hands it to
# the extension over the messaging channel. One writer, one place.
#
# Usage:
#   sh install.sh                # install
#   sh install.sh --dry-run      # print what would be written
#   sh install.sh --uninstall    # remove the host registrations and the launcher
set -eu

DRY=0
UNINSTALL=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --help|-h)
      sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

ROOT=$(cd "$(dirname "$0")" && pwd)

if [ "$UNINSTALL" = 1 ]; then
  if [ "$DRY" = 1 ]; then
    sh "$ROOT/scripts/install-native-host.sh" --uninstall --dry-run
  else
    sh "$ROOT/scripts/install-native-host.sh" --uninstall
  fi
  exit 0
fi

NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ]; then
  echo "error: Node is not installed. Get Node 22 or newer from https://nodejs.org" >&2
  exit 1
fi

MAJOR=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$MAJOR" -lt 22 ] 2>/dev/null; then
  echo "error: Node 22 or newer is required; this is $("$NODE_BIN" --version 2>/dev/null || echo unknown)" >&2
  echo "       Upgrade from https://nodejs.org" >&2
  exit 1
fi

echo "Node $("$NODE_BIN" --version) at $NODE_BIN"
echo

if [ -f "$ROOT/daemon/native-host.mjs" ]; then
  :
else
  echo "error: daemon/native-host.mjs is missing next to this script" >&2
  echo "       Clone the whole repository, not just the installer." >&2
  exit 1
fi

if [ "$DRY" = 1 ]; then
  sh "$ROOT/scripts/install-native-host.sh" --dry-run
else
  sh "$ROOT/scripts/install-native-host.sh"
fi

echo
echo "Next:"
echo "  1. Start the daemon and leave it running:"
echo "       node \"$ROOT/daemon/mcp/server.mjs\""
echo "     It writes the pairing secret on first start."
echo "  2. Open the extension's side panel. It changes from \"No agent connected\""
echo "     to \"Agent connected\" on its own; press \"Check again\" if it does not."
echo
echo "Restart Chrome first if it was already running when you installed this."
