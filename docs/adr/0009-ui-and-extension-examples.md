# ADR-0009: Wave-2 DSH UI, Authorized Remote Surface, and Extension Examples

- **Status:** `Proposed`
- **Owner approval:** `required` (public `api-v1` contract additions, remote-surface security defaults, template defaults, and compatibility matrix commitments)
- **Scope:** `packages/ui`, `examples/provider`, `examples/policy`, `examples/custom-client`
- **Requirements & Scenarios:** `R06`, `R07`, `EXT-01`, `EXT-02`, `COMP-01..03`, `E06`, `E07`
- **Spec references:** spec v0.4 pp.13–19, 26, 29–31, 34, 36–37

## Context

M2 establishes the core session, provider, organization, messaging, agent-tools, and compatibility-gate foundation. Wave 2 implements the user-facing DSH UI and authorized remote surface (`packages/ui`, spec pp.29, 34) and three independently installable third-party extension examples (`examples/provider`, `examples/policy`, `examples/custom-client`, spec pp.13–17, 31, 36–37). All four packages are currently W0 scaffolds. This ADR fixes their public API additions, package boundaries, security model, and verification plan before implementation begins.

## Decision

### 1. `@conductable/api-v1` contract additions and versioning

All new contracts land as additive `0.x` subpaths/exports in `@conductable/api-v1` following ADR-0004 (strict request validation, additive-only response/event evolution, unknown enum values surfaced as `unknown`, zero runtime dependencies):

| Subpath | Additions (proposed) | Consumers | Spec ref |
| --- | --- | --- | --- |
| `./access` | `PolicyHookV1` registration contract (advisory/restrictive policy evaluation; may narrow or deny, never widen grants or bypass harness approvals) and `RemotePrincipalScopeV1` DTO | `examples/policy`, `packages/ui` | spec pp.15, 28, 30 |
| `./organization` | `OrgTemplateV1` DTO (`personal-default`, `team-two-level-conductor`) with `previewTemplate` (diff + validation), authorized `commitTemplate` (stable template ID + revision CAS), idempotent reapplication, explicit conflict reporting when user patches collide, and `exportUserOverrides` | `packages/ui`, `packages/bundle` | spec p.31 |
| `./remote` (new) | Versioned remote client DTOs, query/command/event envelopes, capability/version negotiation handshake (`apiRange` via `satisfiesApiRange`), and stable remote error codes (`UNAUTHENTICATED`, `FORBIDDEN`, `INCOMPATIBLE_API_VERSION`, `RATE_LIMITED`) | `packages/ui`, `examples/custom-client` | spec pp.15–16, 29 |
| `./session` | No breaking changes; `examples/provider` implements existing `RuntimeProviderV1` as `ProviderRegistrationV1.implementation` with `apiRange: '^1.0.0'` on the registration and calls `SessionRegistryV1.register('provider', spec)` | `examples/provider` | spec pp.14–16, 20 |

**Versioning & compatibility (spec pp.15–16, 36–37):**
- Every plugin registration declares `apiRange` on `ProviderRegistrationV1` / `PolicyHookV1`; incompatible in-process plugin registrations fail closed with the existing registry error code `UNSUPPORTED` (`packages/session/src/domain/registry.ts`). Remote clients negotiate `apiRange` on connect and incompatible remote handshakes fail closed with the proposed `./remote` error `INCOMPATIBLE_API_VERSION` and a supported-range diagnostic (`E07`, `COMP-03`).
- Once frozen as an RC candidate, packed tarballs of `examples/provider`, `examples/policy`, and `examples/custom-client` are archived under `fixtures/legacy-plugins/` and tested unmodified against later RC/final releases (`COMP-02`, ADR-0004 §3).
- A test-only v2 facade under `tests/compat/` verifies v1 and v2 clients share the same underlying registry, authorization, and durable data without duplicating state (spec p.16, ADR-0004 §6).

### 2. Package boundaries

Enforced mechanically by `tests/architecture/` (ADR-0003):

- **`packages/ui` (`@conductable/ui`):**
  - Compile-time dependency on `@conductable/api-v1` only (plus declared DSH UI/remote peer contracts where needed; zero imports of conductable implementation packages or direct SQLite access).
  - Contributes native DSH UI panels/views (sessions, organization/templates, messages, tasks, decisions/approvals) and exposes the authorized remote surface over DSH's native `ctx.remoteAccess` + `ctx.connection` services (validated in P0-D, `docs/assumptions/L4.md` A-L4-04) — never spawns a standalone orchestration daemon or custom unauthenticated HTTP server.
  - Supports **personal mode** (implicit owner scope, default template) and **organization mode** (multi-participant scopes, two-level conductor template), driving template preview/diff, validation, and authorized revision-checked commit while retaining user patches/configuration across reloads and upgrades (`E06`, spec p.31).
- **`examples/provider` (`@conductable/example-provider`):**
  - Independent installable plugin depending **only** on `@conductable/api-v1` and `@deepseek-ai/cordis`. Implements `RuntimeProviderV1` as `ProviderRegistrationV1.implementation` (with `apiRange: '^1.0.0'`) and registers via `SessionRegistryV1.register('provider', spec)` (zero imports of `@conductable/session` or other providers). Proves third-party provider install/unload/reload lifecycle and `apiRange` rejection (`EXT-01`, `E06`, `E07`).
- **`examples/policy` (`@conductable/example-policy`):**
  - Independent installable plugin depending **only** on `@conductable/api-v1` and `@deepseek-ai/cordis`. Registers a `PolicyHookV1` (e.g. scope/time-window deny rule) that restricts decisions/messages without touching internal databases or widening native permissions (`EXT-01`, `E06`, `E07`).
- **`examples/custom-client` (`@conductable/example-custom-client`):**
  - Independent external client package depending **only** on `@conductable/api-v1` (browser/Node-safe types + DTOs; zero Cordis or host-internal imports). Connects exclusively over the versioned authorized remote surface exposed by `packages/ui`, demonstrating authenticated query, command, event stream, approval response, and clean `INCOMPATIBLE_API_VERSION` handling (`EXT-02`, `E06`, `E07`).

### 3. Security model

- **Loopback default & authenticated remote ingress (spec p.29):** The remote surface binds loopback (`127.0.0.1`) by default and rejects unauthenticated requests with `401` (`UNAUTHENTICATED`). Any non-loopback / public ingress requires explicit operator opt-in with authentication, TLS, rate limiting (`RATE_LIMITED`), and scoped principal permissions (`FORBIDDEN`).
- **Host-bound identity & revocation (spec pp.18, 29–30, ADR-0007):** Remote sessions authenticate via DSH `ctx.remoteAccess` launch tokens / signed cookies mapped to a bound `ParticipantId` and `PrincipalScope`; revoking a binding or invalidating a peer immediately terminates the connection (`gateway/peer-disposed`, A-L4-04) and rejects subsequent commands. Client-supplied sender IDs, chat/group IDs, or bot tokens are never trusted as human identity.
- **Policy monotonicity (spec pp.28, 30):** `PolicyHookV1` plugins may only add denials or require escalation; they cannot grant permissions absent from `@conductable/organization`, bypass native harness approvals, or mutate grants from untrusted UI/agent text (spec p.26).
- **Zero secret leakage:** Browser-facing UI bundles, remote DTOs, error responses, and example logs/traces never contain raw API keys, bot tokens, session cookies, or host filesystem paths (enforced by `packages/api-v1` browser-safety tests and secret-scan).

### 4. Test plan by requirement row and scenario ID

| Requirement / Scenario | Layer & Command | Verification criteria |
| --- | --- | --- |
| `R06` / `packages/ui` personal & org modes | Unit + contract + host (`pnpm test:unit`, `pnpm test:contract`, `pnpm test:host`) | Personal default template bootstraps owner scope; org mode renders scopes, messages, and decisions; loopback-only default enforces `401` on unauthenticated calls and revokes disposed peers |
| `R06` / `EXT-02` (`examples/custom-client`) | Integration + host (`pnpm test:integration`, `pnpm test:host`) | Custom client authenticates to `packages/ui` remote surface, queries state, submits a command/decision response as a bound human principal, and receives scoped events; unauthorized/revoked token returns `FORBIDDEN`/`UNAUTHENTICATED` |
| `R07` / `EXT-01` (`examples/provider`, `examples/policy`) | Contract + host + install (`pnpm test:contract`, `pnpm test:host`, `pnpm test:install`) | Both examples pack and install independently on a clean DSH profile with zero implementation-package deps; provider registers via `SessionRegistryV1.register('provider', spec)` and serves sessions; policy hook denies matching actions and cannot widen grants |
| `R07` / `COMP-01..03` | Compat (`pnpm test:compat`) | Host support matrix check (`COMP-01`); frozen unmodified RC tarballs of all three examples load and pass against newer builds (`COMP-02`); incompatible `apiRange` fails with `UNSUPPORTED` (in-process) / `INCOMPATIBLE_API_VERSION` (remote) (`COMP-03`); test-only v2 facade shares registry/authz/data |
| `R06`, `R07` / `E06` | E2E + host + install (`pnpm test:e2e:fake`, `pnpm test:host`, `pnpm test:install`) | Preview/diff, validate, and commit `personal-default` and `team-two-level-conductor` templates using stable ID + revision; verify idempotent reapplication and explicit conflict reporting on user patches; install/unload/reload independent provider, policy, and custom-client tarballs without core edits; relaunch host and verify user overrides and extension registrations are preserved (spec pp.31, 37) |
| `R07`, `R08` / `E07` | Compat + host + install (`pnpm test:compat`, `pnpm test:host`, `pnpm test:install`) | Seed frozen unmodified RC example tarballs and user patches, perform an API/DB upgrade, verify frozen artifacts survive without recompilation and user patches are preserved, verify test-only v2 facade coexists on shared registry/authz/data, and verify version-mismatched plugins are rejected (`UNSUPPORTED` / `INCOMPATIBLE_API_VERSION`) without crashing host or other plugins (spec pp.15–16, 37) |

## Alternatives considered

1. **Standalone HTTP/WebSocket daemon in `packages/ui`:** Rejected — violates the DSH-native host mandate (spec p.13) and duplicates authentication/peer lifecycle already provided by DSH `ctx.remoteAccess` + `ctx.connection` (A-L4-04).
2. **Allowing `examples/*` to import `@conductable/session` helpers for convenience:** Rejected — breaks `R07`/`EXT-01` proof that third-party extensions depend solely on `@conductable/api-v1`, and would invalidate frozen-tarball compatibility testing (`COMP-02`).
3. **Allowing `PolicyHookV1` to issue positive grants:** Rejected — violates default-deny authority ownership in `@conductable/organization` and the Decision service (spec pp.19, 28, 30).

## Consequences

- `packages/api-v1` requires one small, coordinator-merged contract PR adding `./remote`, `PolicyHookV1`, and `OrgTemplateV1` before W5 implementation lanes branch.
- `packages/ui` remains decoupled from channel adapters (`channel-telegram`, `channel-discord`) and core domain stores, consuming only public v1 services.
- All three examples serve simultaneously as operator documentation and executable `COMP-02`/`E06`/`E07` compatibility fixtures.

## Open questions for the owner

| ID | Question | Blocks |
| --- | --- | --- |
| Q-01 / Q-05 | *Partially settled (`D316`, `D323`)*: npm scope `@conductable/*` on `https://registry.npmjs.org/` (`D316`, ADR-0014), MIT license (`D323`), R1 target versions `@conductable/api-v1` `1.0.0` / others `0.1.0` (`D323`). Final R1 stable DSH version remains open pending upstream release. | `COMP-02`, `E07`, R1 packaging |
| Q-03 | Post-1.0 deprecation window policy for `@conductable/api-v1` (ADR-0004 proposes ≥ 6 months + 2 stable minors). | `api-v1` 1.0 freeze |
| Q-07 (new) | Should `packages/ui` expose remote access over DSH `web` loopback only in R1, or also ship a documented reverse-proxy/TLS configuration template for public ingress (spec p.29)? | `packages/ui` remote ingress scope |
| Q-08 (new) | Confirm the exact default role/escalation structure of the `team-two-level-conductor` template (spec p.31) before freezing `OrgTemplateV1`. | `E06` template implementation |

## Evidence / revisit trigger

- Revisit after `packages/api-v1` Wave-2 contracts merge and `EXT-01`, `EXT-02`, `E06`, and `E07` run against the pinned DSH host and first frozen RC tarballs.
