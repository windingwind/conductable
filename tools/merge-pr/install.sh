#!/usr/bin/env bash
# Installs tools/merge-pr train daemon into ~/.local/share/conductable/merge-train/bin/
# and loads the macOS launchd user agent (StartInterval=180s = 3 min).
# Copies off external volumes because macOS launchd refuses to execute scripts from removable/external volumes (exit 126).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="${HOME}/.local/share/conductable/merge-train"
BIN_DIR="${DATA_DIR}/bin"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/dev.conductable.merge-train.plist"
LABEL="dev.conductable.merge-train"
NODE_BIN="$(command -v node)"
GH_DIR="$(dirname "$(command -v gh)")"
GIT_DIR="$(dirname "$(command -v git)")"
AGENT_DECK_DIR="$(dirname "$(command -v agent-deck)")"
NODE_DIR="$(dirname "${NODE_BIN}")"
LAUNCH_PATH="${AGENT_DECK_DIR}:${GH_DIR}:${GIT_DIR}:${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

# Forward-sync conflict alarms need the coordinator's agent-deck session id or title; none is hard-coded.
CONDUCTABLE_COORDINATOR_SESSION="${CONDUCTABLE_COORDINATOR_SESSION:-}"
if [[ -z "${CONDUCTABLE_COORDINATOR_SESSION}" ]]; then
  echo "warning: CONDUCTABLE_COORDINATOR_SESSION is unset; forward-sync conflict alarms will not ping the coordinator" >&2
fi

mkdir -p "${BIN_DIR}" "${DATA_DIR}/queue" "${PLIST_DIR}"
for f in index.mjs train-lock.mjs batch.mjs queue.mjs daemon.mjs cli.mjs; do
  cp "${SCRIPT_DIR}/${f}" "${BIN_DIR}/${f}"
done
chmod +x "${BIN_DIR}/cli.mjs"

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
    <string>${BIN_DIR}/cli.mjs</string>
    <string>daemon</string>
  </array>
  <key>StartInterval</key>
  <integer>180</integer>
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
  </dict>
  <key>StandardOutPath</key>
  <string>${DATA_DIR}/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${DATA_DIR}/launchd.err.log</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"
echo "Installed ${LABEL} -> ${BIN_DIR} (${PLIST_PATH})"
