#!/usr/bin/env bash
# Unloads the dev.conductable.merge-train launchd user agent and removes the plist.
# Preserves queue/, priority.txt, and logs under ~/.local/share/conductable/merge-train/.
set -euo pipefail

PLIST_PATH="${HOME}/Library/LaunchAgents/dev.conductable.merge-train.plist"
LABEL="dev.conductable.merge-train"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
rm -f "${PLIST_PATH}"
echo "Uninstalled ${LABEL} (removed ${PLIST_PATH})"
