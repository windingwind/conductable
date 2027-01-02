/**
 * Public v1 contract for the human channel command surface (ADR-0016; R06).
 *
 * Defines minimal, additive, identity-free command DTOs (`send`, `reply`, `createTask`,
 * `assignTask`, `grant`, `revoke`), per-endpoint reply correlation lookup keys (`delivery` |
 * `report`), deterministic `eventId -> RequestId` derivation, strict plain-data snapshot
 * validators, and the `ChannelCommandDispatcherV1` ingress contract.
 *
 * Security invariants:
 * - Zero command DTOs carry caller, sender, actor, owner, chat, group, channel, or guild
 *   authority fields (ADR-0007 §2).
 * - The authenticated human's `BoundClientV1` (from `AccessServiceV1.authenticate({ kind: 'channelIdentity', ... })`)
 *   is passed out-of-band on `ChannelCommandDispatchContextV1`, so every mapped organization,
 *   messaging, and coordination command runs strictly through the services' own grant checks.
 * - `ChannelReplyCorrelationRefV1` is a lookup key, NOT trusted facts: the dispatcher MUST
 *   re-resolve the delivery or report server-side through `context.client`, verify
 *   `ref.endpointRef === context.endpointRef` and delivery to the sending human, and take
 *   authoritative `scopeId` / `taskId` / `messageId` / `correlationId` from the stored record.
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
 * Per-endpoint reply correlation lookup key resolved from an outbound delivery or independent task
 * report previously delivered to the sending human's bound `EndpointRef` (ADR-0016 §3).
 *
 * Lookup key, NOT trusted facts: the dispatcher MUST verify `endpointRef === context.endpointRef`,
 * re-resolve the delivery or report server-side through `context.client`, verify it was delivered
 * to the authenticated human, and obtain authoritative `scopeId` and `taskId` from the stored
 * server-side record rather than trusting fields carried on this ref.
 */
export type ChannelReplyCorrelationRefV1 =
  | {
      /** Correlates a reply to a previously delivered messaging thread. */
      readonly kind: 'delivery'
      /** Canonical bound `EndpointRef` that received the original delivery. */
      readonly endpointRef: EndpointRef
      /** Outbound delivery identifier delivered to `endpointRef` (primary lookup key). */
      readonly deliveryId: DeliveryId
      /** Underlying message identifier (re-verified server-side against the stored delivery). */
      readonly messageId: MessageId
      /** Conversation correlation identifier (re-verified server-side). */
      readonly correlationId: CorrelationId
      /** Advisory scope hint; authoritative `scopeId` MUST come from the stored server-side record. */
      readonly scopeId: ScopeId
      /** Advisory task hint; authoritative `taskId` MUST come from the stored server-side record. */
      readonly taskId?: TaskId
    }
  | {
      /** Correlates a reply to an independent task report delivered to `endpointRef`. */
      readonly kind: 'report'
      /** Canonical bound `EndpointRef` that received the report notification. */
      readonly endpointRef: EndpointRef
      /** Independent report identifier (`@conductable/api-v1/coordination` `ReportId`, primary lookup key). */
      readonly reportId: ReportId
      /** Advisory task hint; authoritative `taskId` MUST come from the stored server-side report record. */
      readonly taskId: TaskId
      /** Advisory scope hint; authoritative `scopeId` MUST come from the stored server-side report record. */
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
      /** Recipient selector resolved strictly within what the caller can see. */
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
      /** Per-endpoint reply correlation lookup key re-resolved server-side against `context.client`. */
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
 *
 * Implementations MUST:
 * 1. Validate `command` with `validateChannelCommandV1(command, { expectedEndpointRef: context.endpointRef })`.
 * 2. For `reply`, treat `command.correlation` strictly as a lookup key: re-resolve the delivery or
 *    report server-side through `context.client`, confirm it was delivered to the sending human,
 *    and use the server-side stored `scopeId` and `taskId` rather than trusting fields on the ref.
 * 3. Resolve `@participant` / `@role` selectors strictly within what `context.client` can see,
 *    returning the same generic error for not-found and not-visible.
 * 4. Store confirmation tokens hashed (never plaintext), single-use, short-TTL, and bound to
 *    `(context.endpointRef, commandDigest)`.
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

/** Delimiter `:` is reserved for segment separation in `deriveChannelCommandRequestId`. */
const EVENT_ID_RE = /^[A-Za-z0-9._@/-]{1,128}$/
const SUFFIX_RE = /^[A-Za-z0-9._-]{1,32}$/
const MAX_JSON_DEPTH = 16

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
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

/**
 * Reads all own enumerable data properties of a plain object into a fresh null-prototype snapshot
 * WITHOUT invoking any getter/setter accessors. Rejects non-plain prototypes, accessor descriptors,
 * forbidden identity/secret keys, and (when `allowed` is provided) unknown keys.
 */
function readPlainDataObject(
  value: unknown,
  label: string,
  allowed?: ReadonlySet<string>,
): ResultV1<Record<string, unknown>> {
  if (!isPlainObject(value)) {
    return fail(conductableError('INVALID', `${label} must be a plain object`))
  }
  const snap: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  let keys: string[]
  try {
    keys = Object.keys(value)
  } catch {
    return fail(conductableError('INVALID', `${label} could not be enumerated`))
  }
  for (const key of keys) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return fail(
        conductableError('INVALID', `${label} must not declare forbidden identity/secret field '${key}'`),
      )
    }
    if (allowed !== undefined && !allowed.has(key)) {
      return fail(conductableError('INVALID', `${label} contains unknown field '${key}'`))
    }
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return fail(conductableError('INVALID', `${label}.${key} descriptor could not be read`))
    }
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      return fail(conductableError('INVALID', `${label}.${key} must be a plain data property`))
    }
    snap[key] = desc.value
  }
  return ok(snap)
}

/**
 * Reads an array into a fresh dense snapshot without invoking element getters.
 */
function readPlainArray(
  value: unknown,
  label: string,
  minLen: number,
  maxLen: number,
): ResultV1<unknown[]> {
  if (!Array.isArray(value) || value.length < minLen || value.length > maxLen) {
    return fail(
      conductableError('INVALID', `${label} must be an array of ${minLen}..${maxLen} items`),
    )
  }
  const out: unknown[] = []
  for (let i = 0; i < value.length; i += 1) {
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, i)
    } catch {
      return fail(conductableError('INVALID', `${label}[${i}] descriptor could not be read`))
    }
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      return fail(conductableError('INVALID', `${label}[${i}] must be a plain data element`))
    }
    out.push(desc.value)
  }
  return ok(out)
}

/**
 * Deeply snapshots and validates a JSON-canonicalizable value (compatible with `canonicalJson`):
 * rejects `Date`, `BigInt`, `NaN`, `Infinity`, `-Infinity`, `undefined`, functions, symbols,
 * accessors, non-plain prototypes, lone surrogates, circular references, and depth > 16.
 */
function snapshotJsonValue(
  value: unknown,
  field: string,
  depth: number,
  seen: Set<object>,
): ResultV1<unknown> {
  if (depth > MAX_JSON_DEPTH) {
    return fail(conductableError('INVALID', `${field} exceeds maximum JSON nesting depth (${MAX_JSON_DEPTH})`))
  }
  if (value === null || typeof value === 'boolean') return ok(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return fail(conductableError('INVALID', `${field} must be a finite JSON number`))
    }
    return ok(Object.is(value, -0) ? 0 : value)
  }
  if (typeof value === 'string') {
    if (!isWellFormedUnicode(value)) {
      return fail(conductableError('INVALID', `${field} must be a well-formed Unicode string`))
    }
    return ok(value)
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return fail(conductableError('INVALID', `${field} must not contain circular references`))
    }
    seen.add(value)
    const itemsRes = readPlainArray(value, field, 0, 256)
    if (!itemsRes.ok) {
      seen.delete(value)
      return itemsRes
    }
    const out: unknown[] = []
    for (let i = 0; i < itemsRes.value.length; i += 1) {
      const child = snapshotJsonValue(itemsRes.value[i], `${field}[${i}]`, depth + 1, seen)
      if (!child.ok) {
        seen.delete(value)
        return child
      }
      out.push(child.value)
    }
    seen.delete(value)
    return ok(out)
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return fail(conductableError('INVALID', `${field} must not contain circular references`))
    }
    seen.add(value)
    let keys: string[]
    try {
      keys = Object.keys(value)
    } catch {
      seen.delete(value)
      return fail(conductableError('INVALID', `${field} could not be enumerated`))
    }
    if (keys.length > 256) {
      seen.delete(value)
      return fail(conductableError('INVALID', `${field} exceeds maximum object key count (256)`))
    }
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (!isWellFormedUnicode(key)) {
        seen.delete(value)
        return fail(conductableError('INVALID', `${field} contains malformed Unicode key`))
      }
      let desc: PropertyDescriptor | undefined
      try {
        desc = Object.getOwnPropertyDescriptor(value, key)
      } catch {
        seen.delete(value)
        return fail(conductableError('INVALID', `${field}.${key} descriptor could not be read`))
      }
      if (!desc || desc.get !== undefined || desc.set !== undefined) {
        seen.delete(value)
        return fail(conductableError('INVALID', `${field}.${key} must be a plain data property`))
      }
      const child = snapshotJsonValue(desc.value, `${field}.${key}`, depth + 1, seen)
      if (!child.ok) {
        seen.delete(value)
        return child
      }
      Object.defineProperty(out, key, {
        value: child.value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    seen.delete(value)
    return ok(out)
  }
  return fail(conductableError('INVALID', `${field} must be a JSON-canonicalizable value`))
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
  const raw = readPlainDataObject(value, field)
  if (!raw.ok) return raw
  const kind = raw.value['kind']
  if (kind === 'participant') {
    const strict = readPlainDataObject(value, field, new Set(['kind', 'participant']))
    if (!strict.ok) return strict
    const p = validateRequiredText(strict.value['participant'], `${field}.participant`, 128)
    if (!p.ok) return p
    return ok({ kind: 'participant', participant: p.value })
  }
  if (kind === 'role') {
    const strict = readPlainDataObject(value, field, new Set(['kind', 'role']))
    if (!strict.ok) return strict
    const r = validateRequiredText(strict.value['role'], `${field}.role`, 128)
    if (!r.ok) return r
    return ok({ kind: 'role', role: r.value })
  }
  return fail(conductableError('INVALID', `${field}.kind must be 'participant' or 'role'`))
}

function validateContentParts(value: unknown, field: string): ResultV1<readonly ContentPartV1[]> {
  const arr = readPlainArray(value, field, 1, 32)
  if (!arr.ok) return arr
  const out: ContentPartV1[] = []
  for (let i = 0; i < arr.value.length; i += 1) {
    const partRes = readPlainDataObject(arr.value[i], `${field}[${i}]`)
    if (!partRes.ok) return partRes
    const partKind = partRes.value['kind']
    if (partKind === 'text') {
      const strict = readPlainDataObject(arr.value[i], `${field}[${i}]`, new Set(['kind', 'text']))
      if (!strict.ok) return strict
      const txt = validateRequiredText(strict.value['text'], `${field}[${i}].text`, 16_384)
      if (!txt.ok) return txt
      out.push({ kind: 'text', text: txt.value })
    } else if (partKind === 'json') {
      const strict = readPlainDataObject(arr.value[i], `${field}[${i}]`, new Set(['kind', 'value']))
      if (!strict.ok) return strict
      if (!isPlainObject(strict.value['value'])) {
        return fail(conductableError('INVALID', `${field}[${i}].value must be a plain JSON object`))
      }
      const jsonVal = snapshotJsonValue(strict.value['value'], `${field}[${i}].value`, 0, new Set())
      if (!jsonVal.ok) return jsonVal
      out.push({ kind: 'json', value: jsonVal.value as Readonly<Record<string, unknown>> })
    } else {
      return fail(conductableError('INVALID', `${field}[${i}].kind must be 'text' or 'json'`))
    }
  }
  return ok(out)
}

/**
 * Validates a `ChannelReplyCorrelationRefV1` (`delivery` or `report`) into an independent
 * plain-data snapshot, enforcing canonical channel `EndpointRef` syntax and strict key allowlists
 * without invoking accessor properties. When `expectedEndpointRef` is provided, fails closed with
 * `FORBIDDEN` if the correlation belongs to a different endpoint.
 */
export function validateChannelReplyCorrelationRefV1(
  value: unknown,
  expectedEndpointRef?: EndpointRef,
): ResultV1<ChannelReplyCorrelationRefV1> {
  const raw = readPlainDataObject(value, 'correlation')
  if (!raw.ok) return raw
  const kind = raw.value['kind']
  if (kind !== 'delivery' && kind !== 'report') {
    return fail(conductableError('INVALID', "correlation.kind must be 'delivery' or 'report'"))
  }
  const allowed =
    kind === 'delivery'
      ? new Set(['kind', 'endpointRef', 'deliveryId', 'messageId', 'correlationId', 'scopeId', 'taskId'])
      : new Set(['kind', 'endpointRef', 'reportId', 'taskId', 'scopeId', 'deliveryId', 'messageId', 'correlationId'])
  const strict = readPlainDataObject(value, 'correlation', allowed)
  if (!strict.ok) return strict
  const obj = strict.value

  const endpoint = validateRequiredText(obj['endpointRef'], 'correlation.endpointRef', 256)
  if (!endpoint.ok) return endpoint
  if (!parseChannelEndpointRef(endpoint.value)) {
    return fail(
      conductableError('INVALID', 'correlation.endpointRef must be a valid canonical channel EndpointRef'),
    )
  }
  if (expectedEndpointRef !== undefined && endpoint.value !== expectedEndpointRef) {
    return fail(conductableError('FORBIDDEN', 'correlation endpointRef does not match authenticated endpoint'))
  }

  const scope = validateRequiredText(obj['scopeId'], 'correlation.scopeId', 128)
  if (!scope.ok) return scope

  if (kind === 'delivery') {
    const deliveryId = validateRequiredText(obj['deliveryId'], 'correlation.deliveryId', 256)
    if (!deliveryId.ok) return deliveryId
    const messageId = validateRequiredText(obj['messageId'], 'correlation.messageId', 256)
    if (!messageId.ok) return messageId
    const correlationId = validateRequiredText(obj['correlationId'], 'correlation.correlationId', 256)
    if (!correlationId.ok) return correlationId
    let taskId: TaskId | undefined
    if (obj['taskId'] !== undefined) {
      const check = validateRequiredText(obj['taskId'], 'correlation.taskId', 256)
      if (!check.ok) return check
      taskId = check.value
    }
    return ok({
      kind: 'delivery',
      endpointRef: endpoint.value,
      deliveryId: deliveryId.value,
      messageId: messageId.value,
      correlationId: correlationId.value,
      scopeId: scope.value,
      ...(taskId !== undefined ? { taskId } : {}),
    })
  }

  const reportId = validateRequiredText(obj['reportId'], 'correlation.reportId', 256)
  if (!reportId.ok) return reportId
  const taskId = validateRequiredText(obj['taskId'], 'correlation.taskId', 256)
  if (!taskId.ok) return taskId
  let deliveryId: DeliveryId | undefined
  if (obj['deliveryId'] !== undefined) {
    const check = validateRequiredText(obj['deliveryId'], 'correlation.deliveryId', 256)
    if (!check.ok) return check
    deliveryId = check.value
  }
  let messageId: MessageId | undefined
  if (obj['messageId'] !== undefined) {
    const check = validateRequiredText(obj['messageId'], 'correlation.messageId', 256)
    if (!check.ok) return check
    messageId = check.value
  }
  let correlationId: CorrelationId | undefined
  if (obj['correlationId'] !== undefined) {
    const check = validateRequiredText(obj['correlationId'], 'correlation.correlationId', 256)
    if (!check.ok) return check
    correlationId = check.value
  }
  return ok({
    kind: 'report',
    endpointRef: endpoint.value,
    reportId: reportId.value as ReportId,
    taskId: taskId.value,
    scopeId: scope.value,
    ...(deliveryId !== undefined ? { deliveryId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
  })
}

/**
 * Validates a parsed `ChannelCommandV1` DTO into an independent plain-data snapshot against strict
 * key allowlists, forbidden identity/secret field guards, JSON-canonicalizable content, ISO
 * timestamps, and (for `reply`) optional per-endpoint correlation binding. Never invokes getters
 * or returns references to mutable caller inputs.
 */
export function validateChannelCommandV1(
  value: unknown,
  options?: { readonly expectedEndpointRef?: EndpointRef },
): ResultV1<ChannelCommandV1> {
  const raw = readPlainDataObject(value, 'command')
  if (!raw.ok) return raw
  const kind = raw.value['kind']
  if (typeof kind !== 'string') {
    return fail(conductableError('INVALID', 'command.kind must be a string'))
  }

  switch (kind) {
    case 'send': {
      const strict = readPlainDataObject(
        value,
        'send',
        new Set(['kind', 'recipient', 'scopeId', 'content', 'delivery', 'taskId', 'confirmationToken']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const rec = validateRecipientSelector(obj['recipient'], 'send.recipient')
      if (!rec.ok) return rec
      const content = validateContentParts(obj['content'], 'send.content')
      if (!content.ok) return content
      let scopeId: ScopeId | undefined
      if (obj['scopeId'] !== undefined) {
        const s = validateRequiredText(obj['scopeId'], 'send.scopeId', 128)
        if (!s.ok) return s
        scopeId = s.value
      }
      let delivery: DeliveryMode | undefined
      if (obj['delivery'] !== undefined) {
        if (typeof obj['delivery'] !== 'string' || !VALID_DELIVERY_MODES.has(obj['delivery'])) {
          return fail(conductableError('INVALID', "send.delivery must be 'inbox', 'wake', or 'batch'"))
        }
        delivery = obj['delivery'] as DeliveryMode
      }
      let taskId: TaskId | undefined
      if (obj['taskId'] !== undefined) {
        const t = validateRequiredText(obj['taskId'], 'send.taskId', 256)
        if (!t.ok) return t
        taskId = t.value
      }
      let confirmationToken: string | undefined
      if (obj['confirmationToken'] !== undefined) {
        const c = validateRequiredText(obj['confirmationToken'], 'send.confirmationToken', 256)
        if (!c.ok) return c
        confirmationToken = c.value
      }
      return ok({
        kind: 'send',
        recipient: rec.value,
        content: content.value,
        ...(scopeId !== undefined ? { scopeId } : {}),
        ...(delivery !== undefined ? { delivery } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(confirmationToken !== undefined ? { confirmationToken } : {}),
      })
    }

    case 'reply': {
      const strict = readPlainDataObject(
        value,
        'reply',
        new Set(['kind', 'correlation', 'content', 'delivery']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const corr = validateChannelReplyCorrelationRefV1(obj['correlation'], options?.expectedEndpointRef)
      if (!corr.ok) return corr
      const content = validateContentParts(obj['content'], 'reply.content')
      if (!content.ok) return content
      let delivery: DeliveryMode | undefined
      if (obj['delivery'] !== undefined) {
        if (typeof obj['delivery'] !== 'string' || !VALID_DELIVERY_MODES.has(obj['delivery'])) {
          return fail(conductableError('INVALID', "reply.delivery must be 'inbox', 'wake', or 'batch'"))
        }
        delivery = obj['delivery'] as DeliveryMode
      }
      return ok({
        kind: 'reply',
        correlation: corr.value,
        content: content.value,
        ...(delivery !== undefined ? { delivery } : {}),
      })
    }

    case 'createTask': {
      const strict = readPlainDataObject(
        value,
        'createTask',
        new Set(['kind', 'scopeId', 'title', 'goal', 'mode', 'assignee', 'completionSummary', 'confirmationToken']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const title = validateRequiredText(obj['title'], 'createTask.title', 256)
      if (!title.ok) return title
      const goal = validateRequiredText(obj['goal'], 'createTask.goal', 4096)
      if (!goal.ok) return goal
      let scopeId: ScopeId | undefined
      if (obj['scopeId'] !== undefined) {
        const s = validateRequiredText(obj['scopeId'], 'createTask.scopeId', 128)
        if (!s.ok) return s
        scopeId = s.value
      }
      let mode: TaskMode | undefined
      if (obj['mode'] !== undefined) {
        if (typeof obj['mode'] !== 'string' || !VALID_TASK_MODES.has(obj['mode'])) {
          return fail(conductableError('INVALID', "createTask.mode must be 'exclusive' or 'collaborative'"))
        }
        mode = obj['mode'] as TaskMode
      }
      let assignee: ChannelRecipientSelectorV1 | undefined
      if (obj['assignee'] !== undefined) {
        const a = validateRecipientSelector(obj['assignee'], 'createTask.assignee')
        if (!a.ok) return a
        assignee = a.value
      }
      let completionSummary: string | undefined
      if (obj['completionSummary'] !== undefined) {
        const cs = validateRequiredText(obj['completionSummary'], 'createTask.completionSummary', 1024)
        if (!cs.ok) return cs
        completionSummary = cs.value
      }
      let confirmationToken: string | undefined
      if (obj['confirmationToken'] !== undefined) {
        const c = validateRequiredText(obj['confirmationToken'], 'createTask.confirmationToken', 256)
        if (!c.ok) return c
        confirmationToken = c.value
      }
      return ok({
        kind: 'createTask',
        title: title.value,
        goal: goal.value,
        ...(scopeId !== undefined ? { scopeId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(assignee !== undefined ? { assignee } : {}),
        ...(completionSummary !== undefined ? { completionSummary } : {}),
        ...(confirmationToken !== undefined ? { confirmationToken } : {}),
      })
    }

    case 'assignTask': {
      const strict = readPlainDataObject(
        value,
        'assignTask',
        new Set(['kind', 'taskId', 'assignee', 'scopeId', 'grantExpiresAt', 'grantCapabilities', 'confirmationToken']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const taskId = validateRequiredText(obj['taskId'], 'assignTask.taskId', 256)
      if (!taskId.ok) return taskId
      const assignee = validateRecipientSelector(obj['assignee'], 'assignTask.assignee')
      if (!assignee.ok) return assignee
      let scopeId: ScopeId | undefined
      if (obj['scopeId'] !== undefined) {
        const s = validateRequiredText(obj['scopeId'], 'assignTask.scopeId', 128)
        if (!s.ok) return s
        scopeId = s.value
      }
      let grantExpiresAt: IsoTimestamp | undefined
      if (obj['grantExpiresAt'] !== undefined) {
        if (!isIsoTimestamp(obj['grantExpiresAt'])) {
          return fail(conductableError('INVALID', 'assignTask.grantExpiresAt must be an ISO-8601 timestamp'))
        }
        grantExpiresAt = obj['grantExpiresAt']
      }
      let grantCapabilities: readonly string[] | undefined
      if (obj['grantCapabilities'] !== undefined) {
        const arr = readPlainArray(obj['grantCapabilities'], 'assignTask.grantCapabilities', 1, 32)
        if (!arr.ok) return arr
        const caps: string[] = []
        for (let i = 0; i < arr.value.length; i += 1) {
          const cap = validateRequiredText(arr.value[i], `assignTask.grantCapabilities[${i}]`, 128)
          if (!cap.ok) return cap
          caps.push(cap.value)
        }
        grantCapabilities = caps
      }
      let confirmationToken: string | undefined
      if (obj['confirmationToken'] !== undefined) {
        const c = validateRequiredText(obj['confirmationToken'], 'assignTask.confirmationToken', 256)
        if (!c.ok) return c
        confirmationToken = c.value
      }
      return ok({
        kind: 'assignTask',
        taskId: taskId.value,
        assignee: assignee.value,
        ...(scopeId !== undefined ? { scopeId } : {}),
        ...(grantExpiresAt !== undefined ? { grantExpiresAt } : {}),
        ...(grantCapabilities !== undefined ? { grantCapabilities } : {}),
        ...(confirmationToken !== undefined ? { confirmationToken } : {}),
      })
    }

    case 'grant': {
      const strict = readPlainDataObject(
        value,
        'grant',
        new Set(['kind', 'grantee', 'capability', 'scopeId', 'resourceRef', 'effect', 'expiresAt', 'confirmationToken']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const grantee = validateRecipientSelector(obj['grantee'], 'grant.grantee')
      if (!grantee.ok) return grantee
      const cap = validateRequiredText(obj['capability'], 'grant.capability', 128)
      if (!cap.ok) return cap
      const scope = validateRequiredText(obj['scopeId'], 'grant.scopeId', 128)
      if (!scope.ok) return scope
      let resourceRef: string | undefined
      if (obj['resourceRef'] !== undefined) {
        const r = validateRequiredText(obj['resourceRef'], 'grant.resourceRef', 256)
        if (!r.ok) return r
        resourceRef = r.value
      }
      let effect: GrantEffect | undefined
      if (obj['effect'] !== undefined) {
        if (typeof obj['effect'] !== 'string' || !VALID_GRANT_EFFECTS.has(obj['effect'])) {
          return fail(conductableError('INVALID', "grant.effect must be 'allow' or 'deny'"))
        }
        effect = obj['effect'] as GrantEffect
      }
      let expiresAt: IsoTimestamp | undefined
      if (obj['expiresAt'] !== undefined) {
        if (!isIsoTimestamp(obj['expiresAt'])) {
          return fail(conductableError('INVALID', 'grant.expiresAt must be an ISO-8601 timestamp'))
        }
        expiresAt = obj['expiresAt']
      }
      let confirmationToken: string | undefined
      if (obj['confirmationToken'] !== undefined) {
        const c = validateRequiredText(obj['confirmationToken'], 'grant.confirmationToken', 256)
        if (!c.ok) return c
        confirmationToken = c.value
      }
      return ok({
        kind: 'grant',
        grantee: grantee.value,
        capability: cap.value,
        scopeId: scope.value,
        ...(resourceRef !== undefined ? { resourceRef } : {}),
        ...(effect !== undefined ? { effect } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(confirmationToken !== undefined ? { confirmationToken } : {}),
      })
    }

    case 'revoke': {
      const strict = readPlainDataObject(
        value,
        'revoke',
        new Set(['kind', 'target', 'scopeId', 'confirmationToken']),
      )
      if (!strict.ok) return strict
      const obj = strict.value
      const targetRaw = readPlainDataObject(obj['target'], 'revoke.target')
      if (!targetRaw.ok) return targetRaw
      let target: RevokeTargetV1
      if (targetRaw.value['kind'] === 'grant') {
        const tk = readPlainDataObject(obj['target'], 'revoke.target', new Set(['kind', 'grantId']))
        if (!tk.ok) return tk
        const gid = validateRequiredText(tk.value['grantId'], 'revoke.target.grantId', 256)
        if (!gid.ok) return gid
        target = { kind: 'grant', grantId: gid.value }
      } else if (targetRaw.value['kind'] === 'binding') {
        const tk = readPlainDataObject(obj['target'], 'revoke.target', new Set(['kind', 'bindingId']))
        if (!tk.ok) return tk
        const bid = validateRequiredText(tk.value['bindingId'], 'revoke.target.bindingId', 256)
        if (!bid.ok) return bid
        target = { kind: 'binding', bindingId: bid.value }
      } else {
        return fail(conductableError('INVALID', "revoke.target.kind must be 'grant' or 'binding'"))
      }
      let scopeId: ScopeId | undefined
      if (obj['scopeId'] !== undefined) {
        const s = validateRequiredText(obj['scopeId'], 'revoke.scopeId', 128)
        if (!s.ok) return s
        scopeId = s.value
      }
      let confirmationToken: string | undefined
      if (obj['confirmationToken'] !== undefined) {
        const c = validateRequiredText(obj['confirmationToken'], 'revoke.confirmationToken', 256)
        if (!c.ok) return c
        confirmationToken = c.value
      }
      return ok({
        kind: 'revoke',
        target,
        ...(scopeId !== undefined ? { scopeId } : {}),
        ...(confirmationToken !== undefined ? { confirmationToken } : {}),
      })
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
 * Derives a deterministic, collision-free, browser-safe `RequestId` from a verified channel
 * platform event (`platform`, canonical `endpointRef`, delimiter-free platform-unique `eventId`,
 * and optional step `suffix` such as `'delegate'` for multi-step `createTask` + `delegate`).
 *
 * `:` is reserved as the segment delimiter and rejected in `eventId` and `suffix` so distinct
 * `(eventId, suffix)` pairs can never collide. Adapters whose platform event IDs contain `:` or
 * exceed 128 chars MUST pre-hash `eventId` (e.g. SHA-256 hex) before calling this helper.
 */
export function deriveChannelCommandRequestId(
  platform: ChannelEndpointPlatform,
  endpointRef: EndpointRef,
  eventId: string,
  suffix?: string,
): ResultV1<RequestId> {
  if (typeof endpointRef !== 'string') {
    return fail(conductableError('INVALID', 'endpointRef must be a string'))
  }
  const parsed = parseChannelEndpointRef(endpointRef)
  if (!parsed || parsed.platform !== platform) {
    return fail(
      conductableError('INVALID', `endpointRef must be a valid canonical '${platform}' channel EndpointRef`),
    )
  }
  if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) {
    return fail(
      conductableError('INVALID', 'eventId must be a string matching /^[A-Za-z0-9._@/-]{1,128}$/ (no colon delimiter)'),
    )
  }
  if (suffix !== undefined && (typeof suffix !== 'string' || !SUFFIX_RE.test(suffix))) {
    return fail(
      conductableError('INVALID', 'suffix must be a string matching /^[A-Za-z0-9._-]{1,32}$/'),
    )
  }
  const base = `chcmd_v1:${platform}:${parsed.botOrAppId}:${parsed.platformUserId}:${eventId}`
  return ok(asRequestId(suffix ? `${base}:${suffix}` : base))
}
