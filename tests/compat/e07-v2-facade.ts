/**
 * Minimal test-only API v2 facade (`ADR-0004 §6`, `ADR-0009 §1`, `E07`).
 *
 * Exposes a second API major (`2.0.0`) alongside `api-v1` (`1.0.0`) in the same Cordis host
 * composition without duplicating registry, authorization, or SQLite storage state:
 * - `conductableSessionV2` negotiates `apiRange` against `2.0.0` (failing closed with structured
 *   `UNSUPPORTED` naming the rejected range and zero partial registration) and delegates provider
 *   registrations and bound session reads/writes to the shared underlying `conductableSessionV1`.
 * - `conductableOrganizationV2` negotiates `apiRange` against `2.0.0` and delegates policy
 *   registrations and bound organization reads to the shared underlying `conductableOrganizationV1`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { BoundClientV1 } from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  isNonEmptyString,
  type Disposer,
  type PageV1,
  type ResultV1,
} from '../../packages/api-v1/src/common/index.js'
import {
  ORGANIZATION_SERVICE_KEY,
  type AuthorityDecisionV1,
  type AuthorityPolicyV1,
  type AuthorityQueryV1,
  type OrganizationRegistryV1,
  type ParticipantRecordV1,
  type ScopeRecordV1,
} from '../../packages/api-v1/src/organization/index.js'
import {
  SESSION_SERVICE_KEY,
  type CreateSessionInputV1,
  type ProviderInstanceId,
  type ProviderRegistrationV1,
  type SessionCommandReceiptV1,
  type SessionId,
  type SessionObservation,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'

export const CONDUCTABLE_API_V2_MAJOR = 2 as const
export const API_V2_VERSION = '2.0.0' as const
export const SESSION_SERVICE_V2_KEY = 'conductableSessionV2' as const
export const ORGANIZATION_SERVICE_V2_KEY = 'conductableOrganizationV2' as const

/** V2 provider registration contract declaring a v2 `apiRange` (e.g. `^2.0.0`). */
export interface ProviderRegistrationV2 extends ProviderRegistrationV1 {}

/** V2 policy hook registration contract declaring a v2 `apiRange` (e.g. `^2.0.0`). */
export interface PolicyHookV2 extends AuthorityPolicyV1 {
  readonly apiRange: string
}

/** Bound v2 session client backed by the shared v1 session store and principal. */
export interface SessionClientV2 {
  readonly apiMajor: typeof CONDUCTABLE_API_V2_MAJOR
  listSessions(): Promise<ResultV1<PageV1<SessionObservation>>>
  getSession(sessionId: SessionId): Promise<ResultV1<SessionObservation>>
  createSession(
    input: { readonly providerInstanceId: ProviderInstanceId } & CreateSessionInputV1,
  ): Promise<ResultV1<SessionCommandReceiptV1>>
}

/** Bound v2 organization client backed by the shared v1 organization store and principal. */
export interface OrganizationClientV2 {
  readonly apiMajor: typeof CONDUCTABLE_API_V2_MAJOR
  listParticipants(): Promise<ResultV1<PageV1<ParticipantRecordV1>>>
  listScopes(): Promise<ResultV1<PageV1<ScopeRecordV1>>>
  explainAuthority(input: AuthorityQueryV1): Promise<ResultV1<AuthorityDecisionV1>>
}

/** V2 session service facade exposed alongside `conductableSessionV1`. */
export interface SessionFacadeV2 {
  readonly apiMajor: typeof CONDUCTABLE_API_V2_MAJOR
  readonly apiVersion: typeof API_V2_VERSION
  register(kind: 'provider', spec: ProviderRegistrationV2): Disposer
  openClient(client: BoundClientV1): SessionClientV2
}

/** V2 organization service facade exposed alongside `conductableOrganizationV1`. */
export interface OrganizationFacadeV2 {
  readonly apiMajor: typeof CONDUCTABLE_API_V2_MAJOR
  readonly apiVersion: typeof API_V2_VERSION
  register(kind: 'policy', policy: PolicyHookV2): Disposer
  openClient(client: BoundClientV1): OrganizationClientV2
}

type SemverTuple = readonly [number, number, number]

function parseSemver(version: string): SemverTuple | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!m) return undefined
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function cmpSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

function matchesComparator(version: SemverTuple, token: string): boolean {
  if (token.startsWith('^')) {
    const base = parseSemver(token.slice(1))
    if (!base) return false
    const upper: SemverTuple =
      base[0] > 0
        ? [base[0] + 1, 0, 0]
        : base[1] > 0
          ? [0, base[1] + 1, 0]
          : [0, 0, base[2] + 1]
    return cmpSemver(version, base) >= 0 && cmpSemver(version, upper) < 0
  }
  const opMatch = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(token)
  if (!opMatch) return false
  const target = parseSemver(opMatch[2]!)
  if (!target) return false
  const cmp = cmpSemver(version, target)
  switch (opMatch[1] ?? '=') {
    case '>=':
      return cmp >= 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    default:
      return cmp === 0
  }
}

/** Evaluates whether `apiVersion` satisfies a whitespace-separated semver `apiRange` (for v2 facade negotiation). */
export function satisfiesApiV2Range(apiVersion: string, apiRange: string): boolean {
  const parsed = parseSemver(apiVersion)
  if (!parsed || !isNonEmptyString(apiRange)) return false
  const tokens = apiRange.trim().split(/\s+/)
  if (tokens.length === 0) return false
  return tokens.every(tok => matchesComparator(parsed, tok))
}

/** Creates the test-only `SessionFacadeV2` delegating to the shared `SessionRegistryV1`. */
export function createSessionFacadeV2(sessionV1: SessionRegistryV1): SessionFacadeV2 {
  return {
    apiMajor: CONDUCTABLE_API_V2_MAJOR,
    apiVersion: API_V2_VERSION,
    register(kind: 'provider', spec: ProviderRegistrationV2): Disposer {
      if (kind !== 'provider') {
        throw conductableError('UNSUPPORTED', `Unsupported v2 session registration kind: ${String(kind)}`)
      }
      if (!isNonEmptyString(spec.apiRange) || !satisfiesApiV2Range(API_V2_VERSION, spec.apiRange)) {
        throw conductableError(
          'UNSUPPORTED',
          `V2 provider '${spec.id}' apiRange '${spec.apiRange}' is incompatible with session API ${API_V2_VERSION}`,
        )
      }
      // Delegate to the single shared v1 provider registry with a v1 bridge range so v1 and v2
      // share provider instances, epochs, and durable session storage with zero duplication.
      return sessionV1.register('provider', {
        ...spec,
        apiRange: '^1.0.0',
      })
    },
    openClient(client: BoundClientV1): SessionClientV2 {
      return {
        apiMajor: CONDUCTABLE_API_V2_MAJOR,
        listSessions: () => client.session.query('list', {}),
        getSession: sessionId => client.session.query('get', { sessionId }),
        createSession: input =>
          client.session.command('create', {
            ...input,
            requestId: input.requestId ?? asRequestId(`v2-create-${Date.now()}`),
          }),
      }
    },
  }
}

/** Creates the test-only `OrganizationFacadeV2` delegating to the shared `OrganizationRegistryV1`. */
export function createOrganizationFacadeV2(organizationV1: OrganizationRegistryV1): OrganizationFacadeV2 {
  return {
    apiMajor: CONDUCTABLE_API_V2_MAJOR,
    apiVersion: API_V2_VERSION,
    register(kind: 'policy', policy: PolicyHookV2): Disposer {
      if (kind !== 'policy') {
        throw conductableError('UNSUPPORTED', `Unsupported v2 organization registration kind: ${String(kind)}`)
      }
      if (!isNonEmptyString(policy.apiRange) || !satisfiesApiV2Range(API_V2_VERSION, policy.apiRange)) {
        throw conductableError(
          'UNSUPPORTED',
          `V2 policy '${policy.id}' apiRange '${policy.apiRange}' is incompatible with organization API ${API_V2_VERSION}`,
        )
      }
      return organizationV1.register('policy', {
        id: policy.id,
        name: policy.name,
        evaluate: policy.evaluate,
      })
    },
    openClient(client: BoundClientV1): OrganizationClientV2 {
      if (!client.organization) {
        throw conductableError('UNAVAILABLE', 'Organization view is not bound on this client')
      }
      const orgView = client.organization
      return {
        apiMajor: CONDUCTABLE_API_V2_MAJOR,
        listParticipants: () => orgView.query('participants', {}),
        listScopes: () => orgView.query('scopes', {}),
        explainAuthority: input => orgView.query('explainAuthority', input),
      }
    },
  }
}

/**
 * Attaches the test-only v2 facades (`conductableSessionV2`, `conductableOrganizationV2`) onto
 * a live Cordis host context alongside v1 (`conductableSessionV1`, `conductableOrganizationV1`).
 */
export function attachV2Facade(ctx: Context): {
  sessionV2: SessionFacadeV2
  organizationV2: OrganizationFacadeV2
  dispose: Disposer
} {
  const rec = ctx as unknown as Record<string, unknown>
  const sessionV1 = rec[SESSION_SERVICE_KEY] as SessionRegistryV1 | undefined
  const organizationV1 = rec[ORGANIZATION_SERVICE_KEY] as OrganizationRegistryV1 | undefined
  if (!sessionV1 || !organizationV1) {
    throw conductableError(
      'UNAVAILABLE',
      'Cannot attach test-v2 facade before conductableSessionV1 and conductableOrganizationV1 are active',
    )
  }

  const sessionV2 = createSessionFacadeV2(sessionV1)
  const organizationV2 = createOrganizationFacadeV2(organizationV1)
  rec[SESSION_SERVICE_V2_KEY] = sessionV2
  rec[ORGANIZATION_SERVICE_V2_KEY] = organizationV2

  let disposed = false
  return {
    sessionV2,
    organizationV2,
    dispose: () => {
      if (disposed) return
      disposed = true
      delete rec[SESSION_SERVICE_V2_KEY]
      delete rec[ORGANIZATION_SERVICE_V2_KEY]
    },
  }
}
