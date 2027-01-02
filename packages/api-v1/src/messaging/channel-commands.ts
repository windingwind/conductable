/**
 * Public v1 contract for the human channel command surface (ADR-0016; R06).
 *
 * Defines minimal, additive, identity-free command DTOs (`send`, `reply`, `createTask`,
 * `assignTask`, `grant`, `revoke`), per-endpoint reply correlation references (`delivery` |
 * `report`), deterministic `eventId -> RequestId` derivation, strict runtime validators, and the
 * `ChannelCommandDispatcherV1` ingress contract.
 *
 * Security invariants:
 * - Zero command DTOs carry caller, sender, actor, owner, chat, group, channel, or guild
 *   authority fields (ADR-0007 §2).
 * - The authenticated human's `BoundClientV1` (from `AccessServiceV1.authenticate({ kind: 'channelIdentity', ... })`)
 *   is passed out-of-band on `ChannelCommandDispatchContextV1`, so every mapped organization,
 *   messaging, and coordination command runs strictly through the services' own grant checks.
 * - Reply correlation refs are bound to the sending human's canonical `EndpointRef`
 *   (`<platform>:<botOrAppId>:<verifiedPlatformUserId>`).
 *
 * Browser-safe: zero Node imports.
 */
import type { BoundClientV1 } from '../access/service.js'
import {
  asRequestId,
  conductableError,
  fail,
  isIsoTimestamp,
  isNonEmptyString,
  ok,
  type IsoTimestamp,
  type RequestId,
  type ResultV1,
} from '../common/index.js'
import type { AssignmentId, ReportId, TaskMode } from '../coordination/types.js'
import {
  parseChannelEndpointRef,
  type ChannelEndpointPlatform,
} from '../organization/endpoint-ref.js'
import type {
  EndpointRef,
  GrantEffect,
  GrantId,
  ParticipantId,
  RevokeTargetV1,
  ScopeId,
} from '../organization/types.js'
import type {
  ContentPartV1,
  CorrelationId,
  DeliveryId,
  DeliveryMode,
  MessageId,
  TaskId,
} from './types.js'

/** Recipient selector parsed from `@participant` or `@role` in a human channel command (ADR-0016). */
export type ChannelRecipientSelectorV1 =
  | {
      /** Explicit participant target (`@participant`). */
      readonly kind: 'participant'
      /** Exact `ParticipantId` or unique handle/name within the resolved scope. */
      readonly participant: string
    }
  | {
      /** Role-based target (`@role`). */
      readonly kind: 'role'
      /** Role label resolved within the target scope. */
      readonly role: string
    }

/**
 * Per-endpoint reply correlation reference resolved from an outbound delivery or independent task
 * report previously delivered to the sending human's bound `EndpointRef` (ADR-0016).
 */
export type ChannelReplyCorrelationRefV1 =
  | {
      /** Correlates a reply to a previously delivered messaging thread. */
      readonly kind: 'delivery'
      /** Canonical bound `EndpointRef` that received the original delivery. */
      readonly endpointRef: EndpointRef
      /** Outbound delivery identifier delivered to `endpointRef`. */
      readonly deliveryId: DeliveryId
      /** Underlying message identifier passed to `messaging.command('reply', { replyTo })`. */
      readonly messageId: MessageId
      /** Conversation correlation identifier of the thread. */
      readonly correlationId: CorrelationId
      /** Organization scope of the thread. */
      readonly scopeId: ScopeId
      /** Optional linked coordination task identifier. */
      readonly taskId?: TaskId
    }
  | {
      /** Correlates a reply to an independent task report delivered to `endpointRef`. */
      readonly kind: 'report'
      /** Canonical bound `EndpointRef` that received the report notification. */
      readonly endpointRef: EndpointRef
      /** Independent report identifier (`@conductable/api-v1/coordination` `ReportId`). */
      readonly reportId: ReportId
      /** Coordination task identifier owning the report. */
      readonly taskId: TaskId
      /** Organization scope of the report. */
      readonly scopeId: ScopeId
      /** Optional outbound delivery identifier when the report arrived via messaging. */
      readonly deliveryId?: DeliveryId
      /** Optional underlying message identifier when replying via `messaging.command('reply')`. */
      readonly messageId?: MessageId
      /** Optional conversation correlation identifier when present. */
      readonly correlationId?: CorrelationId
    }

/**
 * Identity-free parsed human channel command DTO (ADR-0016). Every variant maps directly to
 * existing `@conductable/api-v1` organization, messaging, or coordination commands executed
 * through the authenticated human's `BoundClientV1`.
 */
export type ChannelCommandV1 =
  | {
      /** Sends a message to a chosen `@participant` or `@role` (`messaging.command('send')`). */
      readonly kind: 'send'
      /** Recipient selector resolved within the caller's authorized scope. */
      readonly recipient: ChannelRecipientSelectorV1
      /** Optional explicit scope; when omitted, an unambiguous single scope is required. */
      readonly scopeId?: ScopeId
      /** Message content parts (treated strictly as untrusted data). */
      readonly content: readonly ContentPartV1[]
      /** Requested delivery mode (defaults to `'wake'`). */
      readonly delivery?: DeliveryMode
      /** Optional linked coordination task. */
      readonly taskId?: TaskId
      /** Optional single-use confirmation token answering an ambiguity prompt. */
      readonly confirmationToken?: string
    }
  | {
      /** Replies into a correlated thread or task report (`messaging.command('reply')`). */
      readonly kind: 'reply'
      /** Per-endpoint reply correlation reference bound to the sending human's `EndpointRef`. */
      readonly correlation: ChannelReplyCorrelationRefV1
      /** Reply content parts (treated strictly as untrusted data). */
      readonly content: readonly ContentPartV1[]
      /** Requested delivery mode (defaults to `'wake'`). */
      readonly delivery?: DeliveryMode
    }
  | {
      /** Creates a coordination task (`coordination.command('createTask')`, optionally followed by `delegate`). */
      readonly kind: 'createTask'
      /** Optional explicit scope; when omitted, an unambiguous single scope is required. */
      readonly scopeId?: ScopeId
      /** Short task title. */
      readonly title: string
      /** Task goal description. */
      readonly goal: string
      /** Exclusive (atomic CAS claim) or collaborative assignment mode (defaults to `'exclusive'`). */
      readonly mode?: TaskMode
      /** Optional initial assignee resolved via `@participant` or `@role`. */
      readonly assignee?: ChannelRecipientSelectorV1
      /** Optional completion criteria summary. */
      readonly completionSummary?: string
      /** Optional single-use confirmation token answering an ambiguity prompt. */
      readonly confirmationToken?: string
    }
  | {
      /** Assigns/delegates an existing task (`coordination.command('delegate')`). */
      readonly kind: 'assignTask'
      /** Target task identifier. */
      readonly taskId: TaskId
      /** Target assignee resolved via `@participant` or `@role`. */
      readonly assignee: ChannelRecipientSelectorV1
      /** Optional explicit scope for selector disambiguation. */
      readonly scopeId?: ScopeId
      /** Optional expiry for a task-scoped cross-team grant (ISO-8601). */
      readonly grantExpiresAt?: IsoTimestamp
      /** Optional capabilities requested on the task-scoped grant (bounded by delegator authority). */
      readonly grantCapabilities?: readonly string[]
      /** Optional single-use confirmation token answering an ambiguity prompt. */
      readonly confirmationToken?: string
    }
  | {
      /** Grants a capability (`organization.command('commit')` `grantCapability`; requires admin grant). */
      readonly kind: 'grant'
      /** Grantee resolved via `@participant` or `@role`. */
      readonly grantee: ChannelRecipientSelectorV1
      /** Capability string to grant. */
      readonly capability: string
      /** Explicit scope required for privilege grants (fail closed; no implicit wildcard scope). */
      readonly scopeId: ScopeId
      /** Optional resource reference narrowing the grant. */
      readonly resourceRef?: string
      /** Grant effect (defaults to `'allow'`). */
      readonly effect?: GrantEffect
      /** Optional grant expiry (ISO-8601). */
      readonly expiresAt?: IsoTimestamp
      /** Single-use confirmation token required before mutating grants. */
      readonly confirmationToken?: string
    }
  | {
      /** Revokes an existing grant or endpoint binding (`organization.command('revoke')`; requires admin grant). */
      readonly kind: 'revoke'
      /** Discriminated grant or binding target to revoke. */
      readonly target: RevokeTargetV1
      /** Optional explicit scope for audit/disambiguation. */
      readonly scopeId?: ScopeId
      /** Single-use confirmation token required before revoking. */
      readonly confirmationToken?: string
    }

/**
 * Runtime dispatch context passed by a verified channel adapter to `ChannelCommandDispatcherV1`
 * (ADR-0016). Not a serialized DTO: carries the authenticated human's `BoundClientV1`.
 */
export interface ChannelCommandDispatchContextV1 {
  /**
   * Client bound to the sending human's verified `channelIdentity` principal
   * (`AccessServiceV1.authenticate`). Never derived from chat, group, channel, or guild IDs.
   */
  readonly client: BoundClientV1
  /**
   * Verified canonical 3-segment `EndpointRef` (`<platform>:<botOrAppId>:<verifiedPlatformUserId>`)
   * matching `platform`. Scopes per-endpoint reply correlations and idempotency keys.
   */
  readonly endpointRef: EndpointRef
  /** Verified channel platform (`telegram`, `discord`, or `feishu`). */
  readonly platform: ChannelEndpointPlatform
  /** Platform-unique event identifier mapped deterministically to `RequestId`. */
  readonly eventId: string
  /** ISO-8601 timestamp when the adapter received the verified platform event. */
  readonly receivedAt: IsoTimestamp
}

/** One bounded, secret-free candidate option returned in an ambiguity or confirmation prompt. */
export interface ChannelCommandConfirmationOptionV1 {
  /** Opaque single-use token bound to `(endpointRef, commandDigest)` for button/quick-reply or `/confirm`. */
  readonly confirmationToken: string
  /** Short human-readable label for inline buttons or text prompts (never leaks secrets or out-of-scope IDs). */
  readonly label: string
  /** Optional resolved participant identifier when disambiguating `@role` / `@participant`. */
  readonly participantId?: ParticipantId
  /** Optional resolved scope identifier when disambiguating scope. */
  readonly scopeId?: ScopeId
}

/** Outcome returned by `ChannelCommandDispatcherV1.dispatch`. */
export type ChannelCommandOutcomeV1 =
  | {
      /** The underlying domain command(s) executed (or replayed idempotently). */
      readonly kind: 'executed'
      /** Deterministic `RequestId` derived from `(platform, endpointRef, eventId)`. */
      readonly requestId: RequestId
      /** True when an identical earlier event already settled this command. */
      readonly replayed: boolean
      /** Safe, secret-free summary suitable for returning to the human on the channel. */
      readonly summary: string
      /** Resulting message identifier, when a message or reply was sent. */
      readonly messageId?: MessageId
      /** Resulting delivery identifier, when a message or reply was sent. */
      readonly deliveryId?: DeliveryId
      /** Resulting task identifier, when a task was created or assigned. */
      readonly taskId?: TaskId
      /** Resulting assignment identifier, when a task was assigned. */
      readonly assignmentId?: AssignmentId
      /** Resulting grant identifier, when a capability was granted. */
      readonly grantId?: GrantId
      /** Revocation outcome, when a grant or binding was revoked. */
      readonly revoked?: boolean
    }
  | {
      /** Ambiguous selector or high-impact command requires explicit human confirmation. */
      readonly kind: 'confirmationRequired'
      /** Single-use confirmation token (for `/confirm <token>` or primary confirm button). */
      readonly confirmationToken: string
      /** Short TTL expiry after which the token is rejected (ISO-8601). */
      readonly expiresAt: IsoTimestamp
      /** Safe, secret-free prompt explaining what will execute or which candidate to pick. */
      readonly prompt: string
      /** Bounded interactive options for platform buttons / quick-replies. */
      readonly options: readonly ChannelCommandConfirmationOptionV1[]
    }

/**
 * Ingress dispatcher contract executed by human channel adapters after platform verification and
 * `AccessServiceV1.authenticate({ kind: 'channelIdentity', ... })` (ADR-0016).
 */
export interface ChannelCommandDispatcherV1 {
  /**
   * Validates, resolves, authorizes (strictly through `context.client`), and executes `command`.
   * External errors MUST NOT leak cross-scope existence, tokens, or internal authority state.
   */
  dispatch(
    context: ChannelCommandDispatchContextV1,
    command: ChannelCommandV1,
  ): Promise<ResultV1<ChannelCommandOutcomeV1>>
}

const VALID_DELIVERY_MODES: ReadonlySet<string> = new Set(['inbox', 'wake', 'batch'])
const VALID_TASK_MODES: ReadonlySet<string> = new Set(['exclusive', 'collaborative'])
const VALID_GRANT_EFFECTS: ReadonlySet<string> = new Set(['allow', 'deny'])

const FORBIDDEN_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'caller',
  'sender',
  'from',
  'fromBindingEpoch',
  'actor',
  'actorId',
  'owner',
  'requester',
  'author',
  'chatId',
  'groupId',
  'channelId',
  'guildId',
  'token',
  'secret',
  'principal',
])

const EVENT_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/
const SUFFIX_RE = /^[A-Za-z0-9._-]{1,32}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function validateStrictObjectKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): ResultV1<void> {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return fail(
        conductableError('INVALID', `${label} must not declare forbidden identity/secret field '${key}'`),
      )
    }
    if (!allowed.has(key)) {
      return fail(conductableError('INVALID', `${label} contains unknown field '${key}'`))
    }
  }
  return ok(undefined)
}

function validateRequiredText(value: unknown, field: string, maxLen = 4096): ResultV1<string> {
  if (!isNonEmptyString(value) || !isWellFormedUnicode(value) || value.length > maxLen) {
    return fail(
      conductableError('INVALID', `${field} must be a non-empty well-formed Unicode string (max ${maxLen} chars)`),
    )
  }
  return ok(value)
}

function validateRecipientSelector(value: unknown, field: string): ResultV1<ChannelRecipientSelectorV1> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', `${field} must be an object`))
  }
  const kind = value['kind']
  if (kind === 'participant') {
    const keys = validateStrictObjectKeys(value, new Set(['kind', 'participant']), field)
    if (!keys.ok) return keys
    const p = validateRequiredText(value['participant'], `${field}.participant`, 128)
    if (!p.ok) return p
    return ok({ kind: 'participant', participant: p.value })
  }
  if (kind === 'role') {
    const keys = validateStrictObjectKeys(value, new Set(['kind', 'role']), field)
    if (!keys.ok) return keys
    const r = validateRequiredText(value['role'], `${field}.role`, 128)
    if (!r.ok) return r
    return ok({ kind: 'role', role: r.value })
  }
  return fail(conductableError('INVALID', `${field}.kind must be 'participant' or 'role'`))
}

function validateContentParts(value: unknown, field: string): ResultV1<readonly ContentPartV1[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    return fail(conductableError('INVALID', `${field} must be a non-empty array of at most 32 content parts`))
  }
  for (let i = 0; i < value.length; i += 1) {
    const part = value[i]
    if (!isPlainRecord(part)) {
      return fail(conductableError('INVALID', `${field}[${i}] must be an object`))
    }
    if (part['kind'] === 'text') {
      const keys = validateStrictObjectKeys(part, new Set(['kind', 'text']), `${field}[${i}]`)
      if (!keys.ok) return keys
      const txt = validateRequiredText(part['text'], `${field}[${i}].text`, 16_384)
      if (!txt.ok) return txt
    } else if (part['kind'] === 'json') {
      const keys = validateStrictObjectKeys(part, new Set(['kind', 'value']), `${field}[${i}]`)
      if (!keys.ok) return keys
      if (!isPlainRecord(part['value'])) {
        return fail(conductableError('INVALID', `${field}[${i}].value must be a plain object`))
      }
    } else {
      return fail(conductableError('INVALID', `${field}[${i}].kind must be 'text' or 'json'`))
    }
  }
  return ok(value as readonly ContentPartV1[])
}

/**
 * Validates a `ChannelReplyCorrelationRefV1` (`delivery` or `report`), enforcing canonical channel
 * `EndpointRef` syntax and strict key allowlists. When `expectedEndpointRef` is provided, fails
 * closed with `FORBIDDEN` if the correlation belongs to a different endpoint.
 */
export function validateChannelReplyCorrelationRefV1(
  value: unknown,
  expectedEndpointRef?: EndpointRef,
): ResultV1<ChannelReplyCorrelationRefV1> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', 'correlation must be an object'))
  }
  const kind = value['kind']
  if (kind !== 'delivery' && kind !== 'report') {
    return fail(conductableError('INVALID', "correlation.kind must be 'delivery' or 'report'"))
  }
  const allowed =
    kind === 'delivery'
      ? new Set(['kind', 'endpointRef', 'deliveryId', 'messageId', 'correlationId', 'scopeId', 'taskId'])
      : new Set(['kind', 'endpointRef', 'reportId', 'taskId', 'scopeId', 'deliveryId', 'messageId', 'correlationId'])
  const keys = validateStrictObjectKeys(value, allowed, 'correlation')
  if (!keys.ok) return keys

  const endpoint = validateRequiredText(value['endpointRef'], 'correlation.endpointRef', 256)
  if (!endpoint.ok) return endpoint
  if (!parseChannelEndpointRef(endpoint.value)) {
    return fail(
      conductableError('INVALID', 'correlation.endpointRef must be a valid canonical channel EndpointRef'),
    )
  }
  if (expectedEndpointRef !== undefined && endpoint.value !== expectedEndpointRef) {
    return fail(conductableError('FORBIDDEN', 'correlation endpointRef does not match authenticated endpoint'))
  }

  const scope = validateRequiredText(value['scopeId'], 'correlation.scopeId', 128)
  if (!scope.ok) return scope

  if (kind === 'delivery') {
    for (const reqField of ['deliveryId', 'messageId', 'correlationId'] as const) {
      const check = validateRequiredText(value[reqField], `correlation.${reqField}`, 256)
      if (!check.ok) return check
    }
    if (value['taskId'] !== undefined) {
      const check = validateRequiredText(value['taskId'], 'correlation.taskId', 256)
      if (!check.ok) return check
    }
  } else {
    for (const reqField of ['reportId', 'taskId'] as const) {
      const check = validateRequiredText(value[reqField], `correlation.${reqField}`, 256)
      if (!check.ok) return check
    }
    for (const optField of ['deliveryId', 'messageId', 'correlationId'] as const) {
      if (value[optField] !== undefined) {
        const check = validateRequiredText(value[optField], `correlation.${optField}`, 256)
        if (!check.ok) return check
      }
    }
  }
  return ok(value as unknown as ChannelReplyCorrelationRefV1)
}

/**
 * Validates a parsed `ChannelCommandV1` DTO against strict key allowlists, forbidden identity/secret
 * field guards, ISO timestamps, and (for `reply`) optional per-endpoint correlation binding.
 */
export function validateChannelCommandV1(
  value: unknown,
  options?: { readonly expectedEndpointRef?: EndpointRef },
): ResultV1<ChannelCommandV1> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', 'command must be an object'))
  }
  const kind = value['kind']
  if (typeof kind !== 'string') {
    return fail(conductableError('INVALID', 'command.kind must be a string'))
  }

  switch (kind) {
    case 'send': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'recipient', 'scopeId', 'content', 'delivery', 'taskId', 'confirmationToken']),
        'send',
      )
      if (!keys.ok) return keys
      const rec = validateRecipientSelector(value['recipient'], 'send.recipient')
      if (!rec.ok) return rec
      const content = validateContentParts(value['content'], 'send.content')
      if (!content.ok) return content
      if (value['scopeId'] !== undefined) {
        const s = validateRequiredText(value['scopeId'], 'send.scopeId', 128)
        if (!s.ok) return s
      }
      if (value['delivery'] !== undefined && (typeof value['delivery'] !== 'string' || !VALID_DELIVERY_MODES.has(value['delivery']))) {
        return fail(conductableError('INVALID', "send.delivery must be 'inbox', 'wake', or 'batch'"))
      }
      if (value['taskId'] !== undefined) {
        const t = validateRequiredText(value['taskId'], 'send.taskId', 256)
        if (!t.ok) return t
      }
      if (value['confirmationToken'] !== undefined) {
        const c = validateRequiredText(value['confirmationToken'], 'send.confirmationToken', 256)
        if (!c.ok) return c
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    case 'reply': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'correlation', 'content', 'delivery']),
        'reply',
      )
      if (!keys.ok) return keys
      const corr = validateChannelReplyCorrelationRefV1(value['correlation'], options?.expectedEndpointRef)
      if (!corr.ok) return corr
      const content = validateContentParts(value['content'], 'reply.content')
      if (!content.ok) return content
      if (value['delivery'] !== undefined && (typeof value['delivery'] !== 'string' || !VALID_DELIVERY_MODES.has(value['delivery']))) {
        return fail(conductableError('INVALID', "reply.delivery must be 'inbox', 'wake', or 'batch'"))
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    case 'createTask': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'scopeId', 'title', 'goal', 'mode', 'assignee', 'completionSummary', 'confirmationToken']),
        'createTask',
      )
      if (!keys.ok) return keys
      const title = validateRequiredText(value['title'], 'createTask.title', 256)
      if (!title.ok) return title
      const goal = validateRequiredText(value['goal'], 'createTask.goal', 4096)
      if (!goal.ok) return goal
      if (value['scopeId'] !== undefined) {
        const s = validateRequiredText(value['scopeId'], 'createTask.scopeId', 128)
        if (!s.ok) return s
      }
      if (value['mode'] !== undefined && (typeof value['mode'] !== 'string' || !VALID_TASK_MODES.has(value['mode']))) {
        return fail(conductableError('INVALID', "createTask.mode must be 'exclusive' or 'collaborative'"))
      }
      if (value['assignee'] !== undefined) {
        const a = validateRecipientSelector(value['assignee'], 'createTask.assignee')
        if (!a.ok) return a
      }
      if (value['completionSummary'] !== undefined) {
        const cs = validateRequiredText(value['completionSummary'], 'createTask.completionSummary', 1024)
        if (!cs.ok) return cs
      }
      if (value['confirmationToken'] !== undefined) {
        const c = validateRequiredText(value['confirmationToken'], 'createTask.confirmationToken', 256)
        if (!c.ok) return c
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    case 'assignTask': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'taskId', 'assignee', 'scopeId', 'grantExpiresAt', 'grantCapabilities', 'confirmationToken']),
        'assignTask',
      )
      if (!keys.ok) return keys
      const taskId = validateRequiredText(value['taskId'], 'assignTask.taskId', 256)
      if (!taskId.ok) return taskId
      const assignee = validateRecipientSelector(value['assignee'], 'assignTask.assignee')
      if (!assignee.ok) return assignee
      if (value['scopeId'] !== undefined) {
        const s = validateRequiredText(value['scopeId'], 'assignTask.scopeId', 128)
        if (!s.ok) return s
      }
      if (value['grantExpiresAt'] !== undefined && !isIsoTimestamp(value['grantExpiresAt'])) {
        return fail(conductableError('INVALID', 'assignTask.grantExpiresAt must be an ISO-8601 timestamp'))
      }
      if (value['grantCapabilities'] !== undefined) {
        if (!Array.isArray(value['grantCapabilities']) || value['grantCapabilities'].length === 0 || value['grantCapabilities'].length > 32) {
          return fail(conductableError('INVALID', 'assignTask.grantCapabilities must be a non-empty array of at most 32 strings'))
        }
        for (let i = 0; i < value['grantCapabilities'].length; i += 1) {
          const cap = validateRequiredText(value['grantCapabilities'][i], `assignTask.grantCapabilities[${i}]`, 128)
          if (!cap.ok) return cap
        }
      }
      if (value['confirmationToken'] !== undefined) {
        const c = validateRequiredText(value['confirmationToken'], 'assignTask.confirmationToken', 256)
        if (!c.ok) return c
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    case 'grant': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'grantee', 'capability', 'scopeId', 'resourceRef', 'effect', 'expiresAt', 'confirmationToken']),
        'grant',
      )
      if (!keys.ok) return keys
      const grantee = validateRecipientSelector(value['grantee'], 'grant.grantee')
      if (!grantee.ok) return grantee
      const cap = validateRequiredText(value['capability'], 'grant.capability', 128)
      if (!cap.ok) return cap
      const scope = validateRequiredText(value['scopeId'], 'grant.scopeId', 128)
      if (!scope.ok) return scope
      if (value['resourceRef'] !== undefined) {
        const r = validateRequiredText(value['resourceRef'], 'grant.resourceRef', 256)
        if (!r.ok) return r
      }
      if (value['effect'] !== undefined && (typeof value['effect'] !== 'string' || !VALID_GRANT_EFFECTS.has(value['effect']))) {
        return fail(conductableError('INVALID', "grant.effect must be 'allow' or 'deny'"))
      }
      if (value['expiresAt'] !== undefined && !isIsoTimestamp(value['expiresAt'])) {
        return fail(conductableError('INVALID', 'grant.expiresAt must be an ISO-8601 timestamp'))
      }
      if (value['confirmationToken'] !== undefined) {
        const c = validateRequiredText(value['confirmationToken'], 'grant.confirmationToken', 256)
        if (!c.ok) return c
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    case 'revoke': {
      const keys = validateStrictObjectKeys(
        value,
        new Set(['kind', 'target', 'scopeId', 'confirmationToken']),
        'revoke',
      )
      if (!keys.ok) return keys
      const target = value['target']
      if (!isPlainRecord(target)) {
        return fail(conductableError('INVALID', 'revoke.target must be an object'))
      }
      if (target['kind'] === 'grant') {
        const tk = validateStrictObjectKeys(target, new Set(['kind', 'grantId']), 'revoke.target')
        if (!tk.ok) return tk
        const gid = validateRequiredText(target['grantId'], 'revoke.target.grantId', 256)
        if (!gid.ok) return gid
      } else if (target['kind'] === 'binding') {
        const tk = validateStrictObjectKeys(target, new Set(['kind', 'bindingId']), 'revoke.target')
        if (!tk.ok) return tk
        const bid = validateRequiredText(target['bindingId'], 'revoke.target.bindingId', 256)
        if (!bid.ok) return bid
      } else {
        return fail(conductableError('INVALID', "revoke.target.kind must be 'grant' or 'binding'"))
      }
      if (value['scopeId'] !== undefined) {
        const s = validateRequiredText(value['scopeId'], 'revoke.scopeId', 128)
        if (!s.ok) return s
      }
      if (value['confirmationToken'] !== undefined) {
        const c = validateRequiredText(value['confirmationToken'], 'revoke.confirmationToken', 256)
        if (!c.ok) return c
      }
      return ok(value as unknown as ChannelCommandV1)
    }

    default:
      return fail(
        conductableError(
          'INVALID',
          `Unsupported channel command kind '${kind}' (expected send, reply, createTask, assignTask, grant, or revoke)`,
        ),
      )
  }
}

/**
 * Derives a deterministic, browser-safe `RequestId` from a verified channel platform event
 * (`platform`, canonical `endpointRef`, platform-unique `eventId`, and optional step `suffix`
 * such as `'delegate'` for multi-step `createTask` + `delegate`).
 *
 * Ensures platform webhook retries, gateway reconnects, and restarts replay idempotently through
 * the domain services' transactional command ledgers (ADR-0007 §7, ADR-0016 §4).
 */
export function deriveChannelCommandRequestId(
  platform: ChannelEndpointPlatform,
  endpointRef: EndpointRef,
  eventId: string,
  suffix?: string,
): ResultV1<RequestId> {
  const parsed = parseChannelEndpointRef(endpointRef)
  if (!parsed || parsed.platform !== platform) {
    return fail(
      conductableError('INVALID', `endpointRef must be a valid canonical '${platform}' channel EndpointRef`),
    )
  }
  if (!EVENT_ID_RE.test(eventId)) {
    return fail(
      conductableError('INVALID', 'eventId must match /^[A-Za-z0-9._:@/-]{1,128}$/'),
    )
  }
  if (suffix !== undefined && !SUFFIX_RE.test(suffix)) {
    return fail(
      conductableError('INVALID', 'suffix must match /^[A-Za-z0-9._-]{1,32}$/'),
    )
  }
  const base = `chcmd_v1:${platform}:${parsed.botOrAppId}:${parsed.platformUserId}:${eventId}`
  return ok(asRequestId(suffix ? `${base}:${suffix}` : base))
}
