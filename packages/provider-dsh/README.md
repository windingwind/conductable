# `@conductable/provider-dsh`

Native DeepSeek Harness (DSH) runtime provider implementing `RuntimeProviderV1` over documented
DSH Cordis services (`ctx.agents`, `ctx.sessions`, `ctx.sessionPersistence`, `approval/request`,
`user-questions/request`).

## Public surface

- Cordis plugin entry: `name = 'conductable-provider-dsh'`, `inject`, `apply(ctx, config?)`.
  Registers with `conductableSessionV1` when present and unwinds owned handles on dispose/reload.
- Programmatic exports: `createDshRuntimeProvider`, `DshRuntimeProvider`, `createCordisDshHostPort`,
  `PendingRequestTracker`, `buildDshCapabilities`, `SUPPORTED_DSH_CAPABILITIES`, `computeActionDigest`
  (async, delegating to `@conductable/api-v1/common`), `mapDshHistoryEntry`, and port types
  (`DshHostPort`, `DshAgent`, `DshAgentHandle`, etc.).
- Breaking change note: the package-local `canonicalJsonRfc8785` export was removed; import
  `canonicalJson` and `computeActionDigest` directly from `@conductable/api-v1/common`.

## Configuration

`ProviderDshConfig` (optional):
- `providerInstanceId` (default `'dsh:local'`)
- `defaultLlmProvider` / `defaultLlmModel` (optional defaults for newly created/resumed sessions)

## Limits

- Native DSH approvals and user questions are runtime-only and do not survive host restart (proven
  by P0-E); pre-restart native requests are expired safely while durable Decision history lives in
  the coordination layer.
- Observed sessions are read-only until explicitly adopted (`resume({ adopt: true })`); `dispose()`
  and `detach` never dispose agent handles not owned by this provider.
