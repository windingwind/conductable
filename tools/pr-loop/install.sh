#!/usr/bin/env bash
# Installs tools/pr-loop into ~/.local/share/conductable-pr-loop/ and loads the
# macOS launchd user agent (StartInterval=300s). Copies off external volumes because
# macOS launchd refuses to execute scripts from removable/external volumes (exit 126).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${HOME}/.local/share/conductable-pr-loop"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/dev.conductable.pr-loop.plist"
LABEL="dev.conductable.pr-loop"
NODE_BIN="$(command -v node)"
GH_DIR="$(dirname "$(command -v gh)")"
AGENT_DECK_DIR="$(dirname "$(command -v agent-deck)")"
NODE_DIR="$(dirname "${NODE_BIN}")"
LAUNCH_PATH="${AGENT_DECK_DIR}:${GH_DIR}:${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

# Coordinator pings need the coordinator's agent-deck session id or title; none is hard-coded.
CONDUCTABLE_COORDINATOR_SESSION="${CONDUCTABLE_COORDINATOR_SESSION:-}"
if [[ -z "${CONDUCTABLE_COORDINATOR_SESSION}" ]]; then
  echo "warning: CONDUCTABLE_COORDINATOR_SESSION is unset; pr-loop will not ping the coordinator" >&2
fi
# CONDUCTABLE_PRLOOP_CI_HELD=1 while cloud CI is deliberately unavailable: reviewers are pinged on
# every new head regardless of checks. Reinstall without it once CI runs again.
CONDUCTABLE_PRLOOP_CI_HELD="${CONDUCTABLE_PRLOOP_CI_HELD:-}"

mkdir -p "${INSTALL_DIR}" "${PLIST_DIR}"
cp "${SCRIPT_DIR}/index.mjs" "${INSTALL_DIR}/index.mjs"
cp "${SCRIPT_DIR}/cli.mjs" "${INSTALL_DIR}/cli.mjs"
chmod +x "${INSTALL_DIR}/cli.mjs"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${INSTALL_DIR}/cli.mjs</string>
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LAUNCH_PATH}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>CONDUCTABLE_COORDINATOR_SESSION</key>
    <string>${CONDUCTABLE_COORDINATOR_SESSION}</string>
    <key>CONDUCTABLE_PRLOOP_CI_HELD</key>
    <string>${CONDUCTABLE_PRLOOP_CI_HELD}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${INSTALL_DIR}/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${INSTALL_DIR}/launchd.err.log</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"
echo "Installed ${LABEL} -> ${INSTALL_DIR} (${PLIST_PATH})"
