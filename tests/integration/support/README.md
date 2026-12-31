# Isolated DSH Host Test Support (`tests/integration/support/`)

Shared integration harness owned by lane L4 (`docs/lanes/L4-provider-dsh.md`). Other lanes consume
these helpers directly rather than forking their own `dsh` spawners.

## Exports (`./index.js`)

- `resolveDshCli()` / `getDshVersion()` — resolves the pinned `dsh` CLI (`DSH_CLI` override, then
  `DSH_APP`, then `/Applications/DeepSeek Harness.app/...`).
- `createIsolatedDshHost(options?)` — creates a unique `DSH_HOME` under `artifacts/tmp/` (never
  `~/.dsh`) with implicit credential env vars stripped unless opted in via `credentialsEnv`.
- `host.pluginAdd(specs)` / `host.pluginCommand(args)` — runs `dsh plugin --profile <p> ...` inside
  the isolated home.
- `host.dumpConfig()` + `assertHasPlugin()` / `assertNoPlugin()` — runs `--dump-config` and parses
  YAML safely (preserving `!!js` expressions as `{ __jsExpr }`).
- `host.boot(options?)` — boots the profile (default `web --no-open --port 0`), waits for
  readiness, checks for inactive-plugin warnings and `$DSH_HOME/logs/startup-*.log`, and returns a
  handle with `shutdown()`. Rejects with `DshActivationError` on activation failure unless
  `allowActivationFailure: true`.
- `host.cleanup()` — shuts down all spawned processes and removes the temp `DSH_HOME` (set
  `KEEP_DSH_TMP=1` to inspect post-mortem).
