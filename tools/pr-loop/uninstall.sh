#!/usr/bin/env bash
# Unloads and removes the dev.conductable.pr-loop launchd user agent.
# Pass --purge to also delete ~/.local/share/conductable-pr-loop/ (state and logs).
set -euo pipefail

LABEL="dev.conductable.pr-loop"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
INSTALL_DIR="${HOME}/.local/share/conductable-pr-loop"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
rm -f "${PLIST_PATH}"

if [[ "${1:-}" == "--purge" ]]; then
  rm -rf "${INSTALL_DIR}"
  echo "Uninstalled ${LABEL} and purged ${INSTALL_DIR}"
else
  echo "Uninstalled ${LABEL} (retained state/logs in ${INSTALL_DIR})"
fi
