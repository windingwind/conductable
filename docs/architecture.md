# Architecture

Normative source: spec v0.4 pp.10–20, 24–32. This page records how the repository realizes it and
which rules are machine-enforced. It does not restate product semantics; read the spec for those.

## Packages and planes

| Plane | Package | Role | Work package |
| --- | --- | --- | --- |
| contract | `@conductable/api-v1` | DTOs, schemas, v1 service keys, error codes, SPIs. No implementation. | W1 |
| execution | `@conductable/session` | access service, runtime registry, lifecycle, command ledger, recovery gate, native request tracking | W1 |
| execution | `@conductable/provider-dsh` / `-codex` / `-claude` | one adapter per real harness; own their transport | W2a/b/c |
| organization | `@conductable/organization` | participants, scopes, relations, binding epochs, grants, authority, templates | W3 / W5 |
| coordination | `@conductable/messaging` | durable inbox/outbox, endpoint routing, receipts, wakeup | W3 |
| coordination | `@conductable/coordination` | tasks / assignments / runs / attempts, reports, decisions, escalation | W4 |
| consumer | `@conductable/agent-tools` | DSH tools + scoped MCP + agent endpoint bridge (host-bound identity) | W3 |
| consumer | `@conductable/conductor` | automation via ordinary native DSH sessions; optional, disable-able | W4 |
| consumer | `@conductable/channel-telegram` / `-discord` / `-feishu` | `EndpointTransportV1` transports for Messaging (Feishu/Lark per D315) | W5 |
| consumer | `@conductable/ui` | DSH UI contributions + authorized remote surface | W5 |
| composition | `@conductable/bundle` | tested versions + `cordis.patch.yml`; no code | W6 |

## Dependency rules (enforced by `tests/architecture/boundaries.test.ts`)

1. Compile-time: every package except `bundle` may depend on **no conductable package other than
   `@conductable/api-v1`**. `api-v1` has no runtime dependencies.
2. Runtime collaboration between conductable plugins goes through v1 services resolved by Cordis
   `inject` using the service keys exported by `api-v1`: `conductableAccessV1`,
   `conductableSessionV1`, `conductableRecoveryGateV1`, `conductableOrganizationV1`,
   `conductableMessagingV1`, and `conductableCoordinationV1`. Session never imports a provider;
   providers register through `conductableSessionV1.register('provider', …)`.
3. Sources import only declared entry points: `@conductable/api-v1` and its subpaths `./common`,
   `./access`, `./session`, `./organization`, `./messaging`, `./coordination`. No relative import
   leaves a package's `src/`; no deep import into `@deepseek-ai/*/{src,lib}`.
4. `bundle` contains no source and depends on the **13** runtime plugin packages (all `packages/*`
   except `api-v1` and `bundle`). Channel rows (`telegram`, `discord`, `feishu`) are inserted
   `disabled: true` (explicit user opt-in, spec p.12).
5. DSH packages whose instances must be shared with the host (`@deepseek-ai/cordis`, later any
   `@deepseek-ai/dsh-*` service package) are `peerDependencies` + exact-pinned `devDependencies`,
   never `dependencies` (DSH publish guide).
6. Every package is `private: true` (MIT licensed, D323) until an owner-approved R1 release;
   `pack:all` still produces installable tarballs.

Changing any rule above changes an independent package boundary or compatibility promise and needs
recorded owner approval (AGENTS.md §Execution 4), not just an ADR.

## Plugin packaging

Each installable package declares `dsh.bundle.patch: ./cordis.patch.yml` and
`engines.dsh: ">=0.4.1-alpha.1 <0.5.0"` (pinned host line, see `docs/upstream-matrix.md`). The patch
inserts one row `{ id: conductable-<dir>, name: '@conductable/<dir>' }`. The bundle patch inserts all rows, so a
profile either lists `@conductable/bundle` or individual packages. Plugin entry convention:

```ts
import type { Context } from '@deepseek-ai/cordis'
export const name = 'conductable-<dir>'
export const inject = [/* v1 service keys / DSH services actually required */]
export function apply(ctx: Context) { /* register via ctx.effect / services; return disposers */ }
```

Internal layout is a convention only: `src/index.ts` (activation), `src/public/` (v1 facade),
`src/domain/`, `src/infra/` (I/O, transports, storage), colocated `*.test.ts`. No base classes,
shared dispatcher, `ControllerBase`/`StoreBase` (spec p.17).

## Data ownership

Each package owns its schema and migrations (session overlay, identity, relations, task, message,
delivery, decision are separate). No package reads or writes another package's tables; cross-domain
effects use command → event → reconcile. State change and its outbox row commit in one
transaction; external side effects never run inside a DB transaction. Backing store is profile-local
SQLite via Node 24 built-in `node:sqlite` (ADR-0005, Accepted).

## Test layers and gates

| Suite | Location | Purpose |
| --- | --- | --- |
| architecture | `tests/architecture` | boundary rules above |
| unit | `packages/*/src/**/*.test.ts` | domain logic, reducers, state machines |
| contract | `tests/contracts` | public v1 behaviour; the shared provider contract suite all three providers run |
| integration | `tests/integration` | provider/runtime integration in isolated homes |
| host | `tests/host` | real pinned DSH CLI/headless host in isolated `DSH_HOME` |
| probes | `tests/probes` | real-provider and live-scenario probes (`E01`–`E03`, `E05`–`E07`) |
| e2e | `tests/e2e` | E01–E07 scenario drivers (fake transport only for deterministic CI) |
| security | `tests/security` | spec p.30 attack/failure scenarios |
| compat | `tests/compat` | host support matrix, frozen RC tarballs, test-only v2 facade, R1 distribution readiness |
| install | `scripts/test-install.mjs` | `INSTALL-01` packaged DSH Desktop install, upgrade, rollback, uninstall/reinstall |
| smoke | `scripts/smoke.mjs` | real DSH/Codex/Claude/channel runs, evidence manifests |

`scripts/run-suite.mjs` exits 3 (`NOT_VERIFIED`) for a suite with no tests. Evidence manifests follow
spec p.35 and are written by `scripts/lib/evidence.mjs` to `artifacts/evidence/<test>/<run>/`.
