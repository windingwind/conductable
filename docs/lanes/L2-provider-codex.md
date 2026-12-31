# L2 — `@conductable/provider-codex`

Work package W2b + probes P0-A, P0-E(codex) · Requirements R01, R03 · Spec pp.21–25, 26.
Pinned: codex-cli 0.180.0 (`codex --version`); record any change in `docs/upstream-matrix.md`.

Process and quality: [lane rules](README.md) (naming, PR flow, completion line) and
[`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Scope
A real Codex runtime provider over the Codex **App Server** (stdio first, Unix socket if needed;
WebSocket is experimental and not the first choice), implementing `RuntimeProviderV1` from L1.

## Owns
`packages/provider-codex/**`, `tests/contracts/provider-codex.test.ts`,
`tests/integration/codex/**`, `tests/probes/codex/**`, `fixtures/traces/codex/**`, `docs/blockers/L2-*.md`.

## P0-A first (release-critical; spec p.23)
1. Generate App Server protocol types for the pinned CLI (`codex app-server generate-ts` or the
   pinned equivalent); commit generated types under `src/infra/protocol/` with the generator command
   and version in a header. Never hand-edit generated files.
2. Create two real threads A and B bound to two test participant identities. In a real turn, A calls a
   conductable send tool; B receives it and actively replies via the tool. After restart / binding revocation
   of A, calls with A's old identity are rejected.
3. Find the per-thread / per-process scoped tool path: per-thread MCP config if supported (must be
   measured, not assumed) → otherwise separate App Server instance or controlled per-participant config
   dir carrying a scoped MCP credential (never copy user auth into an unsafe dir) → restricted CLI/IPC
   tool. Experimental dynamic tools only with an ADR pinning the version and regression strategy.
4. If none works: BLOCKER per lanes README. Do **not** fall back to passive receive (R03).
The tool server itself belongs to agent-tools (wave 2); for P0-A build the minimal probe tool inside
`tests/integration/codex/` and record its identity binding design for agent-tools to adopt.

## Must implement
- thread/start, resume, read; turn/start, steer, interrupt; history; preserve native thread id
  (`nativeId`); provider instance id stable and persisted.
- Server requests (approvals etc.) mapped to `PendingRequest` with original request id, action
  digest, generation; responses bound to the original id only.
- Lifecycle: managed stdio child tied to host lifecycle; client disconnect with server alive → verify
  request replay; App Server restart → old in-memory callbacks are invalid; mark expired/IN_DOUBT,
  never apply an old approve to a new request (spec p.25).
- Normalize events with generation/sequence/source/confidence; snapshot reconcile on reconnect.

## Done when
`runProviderContractSuite` passes against the real adapter (deterministic part with recorded traces
+ real smoke); PROV-02 smoke via `scripts/smoke.mjs codex` writes PASS evidence with versions;
P0-A outcome recorded (PASS or BLOCKER) with redacted trace; restart/approval semantics covered.

## Do not
Scrape terminal output for state; expand Codex sandbox/approval policy; depend on other conductable
packages; ship a conductable daemon to keep Codex alive.
