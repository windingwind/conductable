# `tests/host/support/`

Shared real-DSH-host restart and `SIGKILL` crash-injection helpers (`writeHostRestartPatch`,
`waitForHostRestartEvent`, `killHostWithSigkill`, `inspectProfileSessionStorage`) built on top of
`tests/integration/support/` for reuse across L1 (`tests/host/session-restart/`), L2
(`tests/host/codex/`), and L3 (`tests/host/claude/`).
