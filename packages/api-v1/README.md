# @conductable/api-v1

Public contract package for third-party Conductable extensions (providers, policies, and external clients). Contains DTOs, service interfaces, registration SPIs, canonical validators, stable error codes, and browser-safe primitives — no runtime implementation, no database access, and no Node-only globals or built-ins.

## Package Rules & Boundaries

- **Declared entry points only:** `.`, `./common`, `./access`, `./session`, `./organization`, `./messaging`, and `./coordination`. Deep imports into `lib/*` or `src/*` fail closed in TypeScript (`bundler` and `node16`) and Node ESM (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
- **Browser-safe & zero runtime dependencies:** every public entry point bundles for browser targets with no `node:*` built-ins or Node globals (`Buffer`, `process`, `global`, `setImmediate`, etc.) and compiles under `strict: true`, `skipLibCheck: false`, `types: []`, `lib: ["ES2023", "DOM"]`.
- **Host-bound identity:** request DTOs never carry `callerId`/`actorId`. Callers authenticate through `conductableAccessV1` to obtain a `BoundClientV1` whose bound principal is enforced by every domain service.
- **No implementation imports:** third-party plugins must depend only on `@conductable/api-v1` and `@deepseek-ai/cordis` (enforced by `tests/architecture/boundaries.test.ts`).

## Stability & Versioning

- **API major:** `CONDUCTABLE_API_MAJOR = 1` (`1.0.0` service contract).
- **Pre-freeze status (`0.x`):** `@conductable/api-v1` stays `0.x` until the R1 freeze candidate (see `docs/adr/0004-public-api-governance.md`).
  - **Stable v1 surfaces:** `./common`, `./access`, `./session`, `./organization` (including templates and canonical channel `EndpointRef`s), `./messaging`, and `./coordination` (tasks, assignments, runs, attempts, reports, and decisions/escalation).
  - **Evolution rules:** request validation is strict; response and event readers must tolerate additive optional fields; unrecognized enum values surface as `'unknown'`; error codes in `ERROR_CODES` are stable.
  - **Experimental / pending owner policy:** post-1.0 deprecation window (`Q-03`) and any future remote subpath (`ADR-0009`). No production v2 package exists; a test-only v2 facade under `tests/compat/` verifies v1/v2 coexistence on shared registry, authorization, and storage.

## `apiRange` Negotiation

Every third-party plugin declares the semver range of the host API it requires (e.g. `'^1.0.0'`, `'1.0.0'`, `'>=1.0.0 <2.0.0'`), evaluated with `satisfiesApiRange(hostApiVersion, apiRange)`:

- **Provider registrations (`ProviderRegistrationV1.apiRange`):** enforced directly by `SessionRegistryV1.register('provider', spec)`. Both too-old ranges (e.g. `^0.9.0`, `<1.0.0`) and too-new ranges (e.g. `^2.0.0`, `>=2.0.0`, `^1.1.0`) fail closed with a structured `ConductableErrorV1` (`code: 'UNSUPPORTED'`) whose `message` names the rejected range. Refusal is atomic: a rejected provider never subscribes, never increments registration epochs, never mutates active registries, and never disturbs already-registered plugins.
- **Policy plugins (`OrganizationRegistryV1.register('policy', AuthorityPolicyV1)`):** `AuthorityPolicyV1` has no `apiRange` field and `OrganizationRegistryV1.register` takes no range argument. Policy plugins own the check and must validate `satisfiesApiRange(servedVersion, apiRange)` — throwing `conductableError('UNSUPPORTED', ...)` naming the range — **before** calling `organization.register('policy', policy)` (see Example 3 and `examples/policy/src/index.ts`).

## Public Surfaces

| Entry Point | Cordis Key | Scope & Key Invariants |
| --- | --- | --- |
| `@conductable/api-v1/common` | — | `payloadDigest` (browser-safe SHA-256 over canonical JSON), `conductableError` / `ERROR_CODES` / `isConductableErrorV1` / `toConductableError`, `ResultV1` (`ok`/`fail`), `PageV1`, `satisfiesApiRange`, branded IDs (`asRequestId`, `asCursor`, `asRevision`). |
| `@conductable/api-v1/access` | `conductableAccessV1` | `AccessServiceV1`: authenticates local owner or verified ingress credentials into a `BoundClientV1`. Registers `IngressVerifierV1` (binding `epoch` required on `endpointBinding`), `AuthorityAdapterV1`, and domain `BoundViewProviderV1`s. |
| `@conductable/api-v1/session` | `conductableSessionV1`, `conductableRecoveryGateV1` | `SessionRegistryV1.register('provider', ProviderRegistrationV1)` (`apiRange`-checked) and `register('toolAttachmentResolver', ...)`. `RuntimeProviderV1` SPI; `SessionClientV1` queries (`list`, `get`, `history`, `capabilities`, `commandStatus`) and ledged commands (`create`, `resume`, `send`, `steer`, `interrupt`, `detach`, `resolveRequest`). |
| `@conductable/api-v1/organization` | `conductableOrganizationV1` | `OrganizationRegistryV1.register('policy', AuthorityPolicyV1)` (strictly monotonic: may return `{ effect: 'deny', reason }` or `undefined`, never widen grants). `OrganizationClientV1` queries/commands for participants, scopes, relations, bindings, grants, audit, `explainAuthority`, `resolveReportRecipients`, **organization templates** (`listTemplates`, `previewTemplate`, `applyTemplate` with revision CAS and conflict preservation for `personal-default` / `team-two-level-conductor`), and **canonical channel `EndpointRef`s** (below). |
| `@conductable/api-v1/messaging` | `conductableMessagingV1` | `MessagingRegistryV1` (endpoint transports and wakeup hooks) and `MessagingClientV1` for authenticated direct messaging with durable inbox/outbox, `accepted`/`delivered`/`processed`/`IN_DOUBT` states, wakeup batching, and hop-limit enforcement (no LLM relay). |
| `@conductable/api-v1/coordination` | `conductableCoordinationV1` | `CoordinationRegistryV1` and `CoordinationClientV1`: distinct `Task`, `Assignment` (exclusive CAS / collaborative), `ExecutionLease`, `Run`, `Attempt`, and `TaskReport` lifecycle, plus **decisions & escalation** (`DecisionV1`, serial nested escalation preserving original `DecisionId`, native-request + action-digest + generation binding, and revision CAS). |

### Canonical Channel `EndpointRef` Format (`@conductable/api-v1/organization`)

Use `parseChannelEndpointRef` or `isValidChannelEndpointRef` to validate human channel endpoints against the canonical `<platform>:<botOrAppId>:<verifiedPlatformUserId>` syntax (`isChannelEndpointRef` is a case-insensitive prefix detector only — it returns `true` for any `telegram:`/`discord:`/`feishu:` prefix even when the rest of the ref is malformed):

- **Telegram:** `telegram:<botId>:<positiveDecimalUserId>` (e.g. `telegram:bot1:123456789`) — rejects negative group IDs and `@handles`.
- **Discord:** `discord:<appId>:<positiveDecimalSnowflake>` (e.g. `discord:app1:123456789012345678`) — rejects mentions (`<#...>`) and non-numeric IDs.
- **Feishu / Lark:** `feishu:<appId>:<ou_openId>` (e.g. `feishu:cli_a1b2c3:ou_1234567890abcdef`) — requires an app-scoped `ou_[A-Za-z0-9_-]{8,128}` `open_id`; rejects `oc_*` chat IDs, `om_*` message IDs, `on_*` union IDs, and reserved container tokens (`chat`, `group`, `supergroup`, `channel`, `guild`, `server`, `room`, `thread`).

Adapters must extract `platformUserId` exclusively from verified platform author fields (syntax alone does not establish provenance).

## Minimal Compile-Checked Examples

Every TypeScript block below is extracted and compiled strictly (`skipLibCheck: false`, `types: []`, `moduleResolution: "node16"`) against the packed `@conductable/api-v1` tarball by `tests/compat/api-v1-docs-examples.test.ts`.

### 1. Common Digest, Errors & `apiRange` Check

```ts
import {
  ERROR_CODES,
  conductableError,
  fail,
  isConductableErrorV1,
  ok,
  payloadDigest,
  satisfiesApiRange,
  type ResultV1,
} from '@conductable/api-v1/common'

export async function checkCompatibility(hostVersion: string, requiredRange: string): Promise<ResultV1<string>> {
  if (!satisfiesApiRange(hostVersion, requiredRange)) {
    const err = conductableError(
      'UNSUPPORTED',
      `extension requires apiRange '${requiredRange}', host serves ${hostVersion}`,
    )
    return fail(err)
  }
  const digest = await payloadDigest({ hostVersion, requiredRange })
  return ok(digest)
}

export function isUnsupported(value: unknown): boolean {
  return isConductableErrorV1(value) && ERROR_CODES.includes(value.code) && value.code === 'UNSUPPORTED'
}
```

### 2. Registering a Third-Party Provider (`@conductable/api-v1/session`)

```ts
import type { Disposer } from '@conductable/api-v1/common'
import {
  asProviderInstanceId,
  type ProviderRegistrationV1,
  type RuntimeProviderV1,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'

export function registerCustomProvider(
  sessions: SessionRegistryV1,
  implementation: RuntimeProviderV1,
  apiRange = '^1.0.0',
): Disposer {
  const spec: ProviderRegistrationV1 = {
    id: asProviderInstanceId('custom:default'),
    apiRange,
    capabilities: ['session.create', 'session.send'],
    implementation,
  }
  return sessions.register('provider', spec)
}
```

### 3. Restrictive Policy (`apiRange` Guard), Templates & Channel `EndpointRef`s (`@conductable/api-v1/organization`)

```ts
import { conductableError, satisfiesApiRange, type Disposer } from '@conductable/api-v1/common'
import {
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  isValidChannelEndpointRef,
  parseChannelEndpointRef,
  type AuthorityPolicyV1,
  type EndpointRef,
  type OrganizationClientV1,
  type OrganizationRegistryV1,
  type PolicyId,
  type ScopeId,
} from '@conductable/api-v1/organization'

export function registerScopeDenyPolicy(
  organization: OrganizationRegistryV1 & { readonly apiVersion?: string },
  deniedScope: ScopeId,
  apiRange = '^1.0.0',
): Disposer {
  const servedVersion = organization.apiVersion ?? '1.0.0'
  if (!satisfiesApiRange(servedVersion, apiRange)) {
    throw conductableError(
      'UNSUPPORTED',
      `policy requires apiRange '${apiRange}', host serves ${servedVersion}`,
    )
  }
  const policy: AuthorityPolicyV1 = {
    id: 'policy:restrict-scope' as PolicyId,
    name: 'Restrict Scope Policy',
    evaluate(input) {
      if (input.scopeId === deniedScope) {
        return { effect: 'deny', reason: `scope ${deniedScope} requires manual approval` }
      }
      return undefined
    },
  }
  return organization.register('policy', policy)
}

export async function previewTeamTemplate(orgClient: OrganizationClientV1) {
  return orgClient.query('previewTemplate', { templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID })
}

export function validateFeishuEndpoint(raw: string): string | undefined {
  const ref = raw as EndpointRef
  if (!isValidChannelEndpointRef(ref)) return undefined
  const parsed = parseChannelEndpointRef(ref)
  return parsed?.platform === 'feishu' ? parsed.platformUserId : undefined
}
```

### 4. Bound Client Across `access`, `messaging`, and `coordination` (Tasks & Decisions)

```ts
import type { AccessServiceV1, BoundClientV1 } from '@conductable/api-v1/access'
import { asRequestId } from '@conductable/api-v1/common'
import type { DecisionId, DecisionV1, TaskId } from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'

export async function inspectBoundWork(
  access: AccessServiceV1,
  ownerSecret: string,
  peer: ParticipantId,
  scopeId: ScopeId,
  taskId: TaskId,
  decisionId: DecisionId,
): Promise<{ client: BoundClientV1; decision: DecisionV1 | undefined } | undefined> {
  const auth = await access.authenticate({ kind: 'localOwner', secret: ownerSecret })
  if (!auth.ok) return undefined
  const client = auth.value

  if (client.messaging) {
    await client.messaging.command('send', {
      requestId: asRequestId('example-msg-1'),
      to: peer,
      scopeId,
      kind: 'request',
      content: [{ kind: 'text', text: 'Status check' }],
      delivery: 'wake',
    })
  }
  let decision: DecisionV1 | undefined
  if (client.coordination) {
    await client.coordination.query('getTask', { taskId })
    const res = await client.coordination.query('getDecision', { decisionId })
    if (res.ok) decision = res.value
  }
  return { client, decision }
}
```
