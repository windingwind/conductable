# L4 — `@conductable/provider-dsh` + host integration harness

Work package W2a + probes P0-C, P0-D(remote), P0-E(dsh) · Requirements R01, R03, R05 · Spec pp.21–25, 29.
Host: official DSH 0.4.1-alpha.1; source reference `upstream/deepseek-harness` @ `c66d0951`.

Process and quality: [lane rules](README.md) (naming, PR flow, completion line) and
[`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Scope
Native DSH sessions as a conductable runtime provider using documented host services, plus the shared
isolated-host test harness every lane uses for integration tests.

## Owns
`packages/provider-dsh/**`, `tests/contracts/provider-dsh.test.ts`, `tests/integration/support/**`,
`tests/integration/dsh/**`, `fixtures/traces/dsh/**`, `docs/blockers/L4-*.md`.

## Deliver first: `tests/integration/support/`
Helpers to: resolve the pinned `dsh` CLI (env `DSH_CLI` override); create a temp `DSH_HOME`;
`dsh plugin --profile <p> add <path>`; `--dump-config` assertions; boot and detect activation success /
failure (`$DSH_HOME/logs/startup-*.log`); clean shutdown. Credentials are opt-in via explicit env,
never copied from `~/.dsh`. Announce to the coordinator when usable.

## P0-C (spec p.23)
Native session create, resume, send, interrupt; native request (approval / user question) round trip;
tool execution recorded with caller identity — an identity-sensitive operation without an agent caller
(`ToolExecution.agent` missing) must fail; tool/event registration, dispose, hot reload; never dispose
handles conductable does not own. Read first: `docs/cordis-primer.md`, `docs/capability-seams.md`,
`docs/agent-lifecycle.md`, `docs/tool-execution-pipeline.md`, `packages/core/{agent,session}`,
`packages/session/session-persistence*`, `packages/interaction/{user-approval,user-questions}`.

## P0-D (remote part)
DSH remote is host–client RPC, not automatically an authenticated ingress. Probe
`remoteAccess` / remote connection / token mechanisms (`packages/api/remote-access`): two bound clients
read/write; cross-scope rejection, revocation, reconnect. Default loopback. Record findings for the ui
and custom-client lanes.

## Must implement
`RuntimeProviderV1` over native services; `nativeId` = DSH session id; managed/adopted/observed;
approvals/questions as `PendingRequest`; whether host approvals survive restart is decided by P0
evidence, otherwise keep Decision history and expire safely.

## Done when
Integration harness used by at least one other lane; contract suite + PROV-01 real smoke PASS;
P0-C/P0-D(remote)/P0-E(dsh) recorded with traces; no private/internal upstream symbol imported
(internal symbols read in source are not contracts — if required, BLOCKER).

## Do not
Create a second agent loop; patch or fork DSH; depend on unreleased APIs; scrape UI/terminal text.
