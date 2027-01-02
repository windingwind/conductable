/// <reference types="@deepseek-ai/cordis" preserve="true" />
/**
 * `@conductable/api-v1/internal` — Tier 2 internal co-versioned Conductable protocol and
 * Tier 3 host (DSH/Cordis) ambient service types.
 *
 * INTERNAL ONLY — NO SEMVER STABILITY PROMISE:
 * Third-party plugins and extensions (`examples/**`) MUST NOT import `@conductable/api-v1/internal`.
 * This subpath is excluded from the public `scripts/api-report.mjs` surface and carries no
 * backwards-compatibility guarantee outside co-versioned first-party `@conductable/*` releases.
 *
 * First-party `@conductable/*` plugins MUST import internal service keys, interfaces, and host
 * ambient types from here rather than redeclaring literals or interfaces locally.
 */
import type { AccessServiceV1, AccessSubjectV1, AuthorityRequestV1 } from '../access/index.js'
import type { CoordinationRegistryV1 } from '../coordination/index.js'
import type { MessagingRegistryV1 } from '../messaging/index.js'
import type { OrganizationRegistryV1 } from '../organization/index.js'
import type { RecoveryGateObserverV1, SessionRegistryV1 } from '../session/index.js'
import { conductableError, fail, ok, type ResultV1 } from '../common/index.js'
import type { RestartRecoveryStageV1 } from '../session/index.js'

// ---------------------------------------------------------------------------
// Tier 2: Internal co-versioned Conductable protocol
// ---------------------------------------------------------------------------

/** Internal Cordis service key for Stage 1–6 recovery-gate owner registration (never exposed on `conductableRecoveryGateV1`). */
export const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const

/** Exact wire/runtime protocol version required between the recovery gate provider and all stage-owner consumers. */
export const INTERNAL_RECOVERY_PROTOCOL_VERSION = 1 as const

/** Stage-owner handle granted to each registered recovery participant for its owned stage(s). */
export interface InternalRecoveryStageHandle {
  start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void
  complete(
    stage: RestartRecoveryStageV1,
    outcome: 'ready' | 'degraded' | 'failed',
    detail?: Readonly<Record<string, unknown>>,
  ): void
}

/** Internal recovery-gate owner registry provided by `@conductable/session` under `RECOVERY_GATE_REPORTER_REGISTRY_KEY`. */
export interface InternalRecoveryReporterRegistry {
  /** Protocol version checked by all consumers; mismatches fail closed with `UNAVAILABLE`. */
  readonly protocolVersion: number
  /** Registers an owner for one or more recovery stages. */
  registerOwner(
    ownerId: string,
    stages: readonly RestartRecoveryStageV1[],
  ): InternalRecoveryStageHandle
}

/**
 * Validates the internal recovery reporter registry retrieved from Cordis `Context`.
 * Fails closed with `UNAVAILABLE` when absent, malformed, or on any `protocolVersion` mismatch.
 */
export function resolveInternalRecoveryReporterRegistry(
  raw: unknown,
  consumerName: string,
): ResultV1<InternalRecoveryReporterRegistry> {
  if (raw === undefined || raw === null) {
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry (${RECOVERY_GATE_REPORTER_REGISTRY_KEY}) is absent`,
      ),
    )
  }
  if (typeof raw !== 'object') {
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry has invalid type (${typeof raw})`,
      ),
    )
  }
  const candidate = raw as Partial<InternalRecoveryReporterRegistry>
  let protocolVersion: unknown
  let registerOwner: unknown
  try {
    protocolVersion = candidate.protocolVersion
    registerOwner = candidate.registerOwner
  } catch (err) {
    const errName = err instanceof Error && err.name ? err.name : 'unknown'
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry threw while reading properties (${errName})`,
      ),
    )
  }
  if (typeof protocolVersion !== 'number') {
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry is missing numeric protocolVersion (expected ${INTERNAL_RECOVERY_PROTOCOL_VERSION})`,
      ),
    )
  }
  if (protocolVersion !== INTERNAL_RECOVERY_PROTOCOL_VERSION) {
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry protocolVersion mismatch (got ${protocolVersion}, expected ${INTERNAL_RECOVERY_PROTOCOL_VERSION}; coordinated upgrade required)`,
      ),
    )
  }
  if (typeof registerOwner !== 'function') {
    return fail(
      conductableError(
        'UNAVAILABLE',
        `${consumerName}: internal recovery reporter registry is missing registerOwner()`,
      ),
    )
  }
  return ok(candidate as InternalRecoveryReporterRegistry)
}

/**
 * Internal first-party extension of `AccessServiceV1` exposing subject-level authorization
 * for host-internal delivery workers (`@conductable/messaging`).
 */
export interface AccessWithSubjectAuthorizer extends AccessServiceV1 {
  getOwnerSecret?(): string
  authorizeSubject?(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>>
}

/**
 * First-party sibling storage plugin IDs that own Stage 1 (`migration-backup`) SQLite databases
 * and are awaited by `@conductable/session` when mounted in the same recovery-gate scope.
 */
export const KNOWN_STAGE1_OWNER_PLUGINS = [
  'conductable-organization',
  'conductable-messaging',
  'conductable-coordination',
] as const

/** Set form of `KNOWN_STAGE1_OWNER_PLUGINS` for O(1) lookup during Stage 1 owner discovery. */
export const KNOWN_STAGE1_OWNER_PLUGIN_SET: ReadonlySet<string> = new Set(KNOWN_STAGE1_OWNER_PLUGINS)

/**
 * Tier 2 internal Cordis service key under which `@conductable/ui` publishes its surface handle
 * while the UI surface contract is stabilizing (graduates to Tier 1 once frozen).
 */
export const UI_SERVICE_KEY = 'conductableUiV1' as const

// ---------------------------------------------------------------------------
// Tier 3: Host (DSH / Cordis) ambient service types
// ---------------------------------------------------------------------------

/** Host Cordis service key providing the active DSH profile name and home directory. */
export const HOST_PROFILE_CONTEXT_KEY = 'profileContext' as const

/** Host Cordis service key providing the DSH path resolver function. */
export const HOST_DSH_PATH_KEY = 'dshPath' as const

/** Ambient DSH host `profileContext` service shape (Tier 3; validated at runtime before use). */
export interface DshProfileContext {
  readonly name?: unknown
  readonly home?: unknown
}

/** Ambient DSH host `dshPath` category directory (mirrors `@deepseek-ai/dsh-home-paths`). */
export type DshHomeCategory = 'config' | 'data' | 'state' | 'cache' | 'backup'

/** Ambient DSH host `dshPath` location override (mirrors `@deepseek-ai/dsh-home-paths`). */
export interface DshPathLocation {
  readonly category: DshHomeCategory
  readonly dshHome?: string | undefined
}

/**
 * Ambient DSH host `dshPath` service shape (Tier 3; mirrors `@deepseek-ai/dsh-home-paths`).
 * Callers pass a home category (or `{ category, dshHome }`) followed by path segments.
 */
export type DshPathFn = (location: DshHomeCategory | DshPathLocation, ...segments: string[]) => string

declare module '@deepseek-ai/cordis' {
  interface Context {
    // Tier 1 public Conductable v1 services (kept here so public .d.ts subpaths remain Cordis-free)
    conductableAccessV1: AccessServiceV1
    conductableSessionV1: SessionRegistryV1
    conductableRecoveryGateV1: RecoveryGateObserverV1
    conductableOrganizationV1: OrganizationRegistryV1
    conductableMessagingV1: MessagingRegistryV1
    conductableCoordinationV1: CoordinationRegistryV1
    // Tier 2 internal co-versioned services
    __conductableRecoveryGateReporterRegistry: InternalRecoveryReporterRegistry
    conductableUiV1: unknown
    // Tier 3 host (DSH / Cordis) ambient services
    profileContext: DshProfileContext
    dshPath: DshPathFn
  }
}
