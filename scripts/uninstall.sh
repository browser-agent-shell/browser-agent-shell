#!/bin/sh
# Uninstall chrome-agent-shell cleanly.
#
# Removes: native messaging host manifests for four browsers, the build output and
# the stable test profile. Never touches the user's tabs, their profile, or any
# file outside the paths listed here.
#
# Usage:
#   sh scripts/uninstall.sh --dry-run     # list what would be removed
#   sh scripts/uninstall.sh               # remove it
set -eu

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

HOST_NAME="com.chrome_agent_shell.agent"
ROOT=$(cd "$(dirname "$0")/.." && pwd)

paths=""
add() { paths="$paths$1
"; }

# Native messaging host manifests. Chrome/Chromium share one directory on macOS;
# Edge and Brave each have their own.
add "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/Library/Application Support/Chromium/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/.config/google-chrome/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/.config/chromium/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/.config/microsoft-edge/NativeMessagingHosts/$HOST_NAME.json"
add "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/$HOST_NAME.json"

# Build output and the stable-run profile created by the test harness.
add "$ROOT/dist"
add "$HOME/.chrome-agent-shell/stable-profile"

# Audit log the daemon wrote.
add "$HOME/.chrome-agent-shell/audit.jsonl"

echo "chrome-agent-shell uninstall — $( [ "$DRY" = 1 ] && echo 'dry run, nothing will be removed' || echo 'removing')"
echo

found=0
for p in $paths; do
  if [ -e "$p" ]; then
    found=1
    if [ "$DRY" = 1 ]; then
      echo "  would remove  $p"
    else
      rm -rf "$p"
      echo "  removed       $p"
    fi
  fi
done

[ "$found" = 0 ] && echo "  nothing to remove"

echo
echo "Not touched, on purpose:"
echo "  - your Chrome profile and its tabs"
echo "  - the extension's own storage (remove the extension in chrome://extensions,"
echo "    which clears chrome.storage for it)"
echo "  - this repository"

if [ "$DRY" = 1 ]; then
  echo
  echo "Re-run without --dry-run to apply."
fi
