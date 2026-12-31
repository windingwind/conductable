/**
 * Shared v1 scalar brands, pagination, revision, lifecycle, and command receipt primitives.
 * Only semantics reused by >=2 services belong here; no base classes or dispatchers (spec p.17).
 */
import type { ConductableErrorV1 } from './errors.js'

/** Semantic version major of the public API contract implemented by this package build. */
export const CONDUCTABLE_API_MAJOR = 1 as const

/** Idempotent cleanup callback returned by every registration and subscription. */
export type Disposer = () => void

/** Nominal brand helper for opaque IDs and validated scalar types. */
export type Brand<T, B extends string> = T & { readonly __brand: B }

/** Caller-supplied idempotency key carried by every side-effecting command (spec pp.16, 20; ADR-0007 §7). */
export type RequestId = Brand<string, 'RequestId'>

/**
 * Opaque ledger namespace of one authenticated identity (ADR-0007 §7). Issued by the access service,
 * stable across binding epochs of the same participant, and never parsed by consumers; it keys
 * idempotency history so no caller can read another caller's records.
 */
export type IdentityNamespace = Brand<string, 'IdentityNamespace'>

/** Opaque pagination cursor returned by paged queries. */
export type Cursor = Brand<string, 'Cursor'>

/** Monotonic non-negative safe integer revision for optimistic concurrency (spec p.17). */
export type Revision = Brand<number, 'Revision'>

/** Optimistic concurrency precondition: exact revision or `'none'` when entity must not exist. */
export type ExpectedRevision = Revision | 'none'

/** Mixin for DTOs that carry a monotonic revision number. */
export interface RevisionedV1 {
  /** Current monotonic revision of the entity. */
  readonly revision: Revision
}

/** Standard cursor-based pagination parameters for list queries. */
export interface PageQueryV1 {
  /** Maximum number of items to return (positive integer). */
  readonly limit?: number
  /** Opaque cursor returned by a previous page. */
  readonly cursor?: Cursor
}

/** Standard cursor-paged query response envelope (directive §8: every list query pages). */
export interface PageV1<T> {
  /** Items in this page. */
  readonly items: readonly T[]
  /** Cursor for fetching the next page; omitted when no more pages exist. */
  readonly nextCursor?: Cursor
  /** Optional total item count when cheaply known. */
  readonly total?: number
}

/** @deprecated removed before the M2 Integration Candidate; use `PageV1`. */
export type Page<T> = PageV1<T>

/** Exhaustive list of command receipt statuses (`accepted` != completed; spec pp.16, 20, 24). */
export const COMMAND_RECEIPT_STATUSES = ['accepted', 'rejected', 'in-doubt'] as const

/** Union of command receipt statuses. */
export type CommandReceiptStatus = (typeof COMMAND_RECEIPT_STATUSES)[number]

/**
 * Immediate acknowledgement returned by a provider SPI command (`RuntimeProviderV1`).
 * Public bound-client commands return `ResultV1<...Receipt>` instead (see `result.ts`).
 */
export interface CommandReceiptV1<TData = Readonly<Record<string, unknown>>> {
  /** Caller-supplied idempotency key echoed back. */
  readonly requestId: RequestId
  /** `accepted` (not yet done), `rejected` (no effect), or `in-doubt` (reconcile, do not retry). */
  readonly status: CommandReceiptStatus
  /** Structured error present when `status` is `rejected` or `in-doubt`. */
  readonly error?: ConductableErrorV1
  /** Optional JSON-serializable payload known at acceptance time (e.g. created `sessionRef`). */
  readonly data?: TData
}

/** Returns true when `value` is a recognized `CommandReceiptStatus`. */
export function isCommandReceiptStatus(value: unknown): value is CommandReceiptStatus {
  return typeof value === 'string' && (COMMAND_RECEIPT_STATUSES as readonly string[]).includes(value)
}

/** Returns true when `value` is a string containing at least one non-whitespace character. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Brands a non-empty string as `RequestId`; throws `RangeError` with the offending value otherwise. */
export function asRequestId(value: string): RequestId {
  if (!isNonEmptyString(value)) {
    throw new RangeError(`RequestId must be a non-empty string, got ${JSON.stringify(value)}`)
  }
  return value as RequestId
}

/** Brands a non-empty string as `Cursor`; throws `RangeError` with the offending value otherwise. */
export function asCursor(value: string): Cursor {
  if (!isNonEmptyString(value)) {
    throw new RangeError(`Cursor must be a non-empty string, got ${JSON.stringify(value)}`)
  }
  return value as Cursor
}

/** Returns true when `value` is a non-negative safe integer. */
export function isRevision(value: unknown): value is Revision {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Brands a non-negative safe integer as `Revision`; throws `RangeError` otherwise. */
export function asRevision(value: number): Revision {
  if (!isRevision(value)) {
    throw new RangeError(`Revision must be a non-negative safe integer, got ${String(value)}`)
  }
  return value
}

/** Returns true when `value` contains no lone UTF-16 surrogates (UTF-8 encoding is lossless). */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}
