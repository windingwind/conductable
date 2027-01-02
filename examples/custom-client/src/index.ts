/**
 * @conductable/example-custom-client — independent external client built strictly on
 * `@conductable/api-v1` (R06 / R07 / EXT-02, COMP-02, COMP-03, ADR-0009).
 *
 * Constraints:
 * - Browser/Node-safe: zero Cordis, zero Node-only modules, zero host-internal imports.
 * - Connects exclusively through an authenticated, version-negotiated remote transport
 *   (loopback default; fails closed with `INCOMPATIBLE_API_VERSION` on range mismatch).
 * - Identity-free command DTOs: rejects caller-supplied identity fields (`actorId`, `senderId`,
 *   `principalId`, `participantId`, `userId`, `ownerId`) before transport dispatch.
 * - Never embeds or echoes raw tokens or host filesystem paths in errors.
 */
import {
  conductableError,
  satisfiesApiRange,
  type ConductableErrorV1,
  type Disposer,
  type ResultV1,
  ok,
  fail,
} from '@conductable/api-v1/common'

export const name = 'conductable-example-custom-client'

/** Default versioned remote API range requested by `@conductable/example-custom-client`. */
export const EXAMPLE_CLIENT_API_RANGE = '^1.0.0'

/** Strictly allowlisted keys for `RemoteCommandPayloadV1`; any extra key (e.g. `actorId`, `sender`, `caller`, `from`) is rejected with `INVALID`. */
const ALLOWED_COMMAND_KEYS = new Set([
  'action',
  'reason',
  'content',
  'requestId',
  'revision',
  'expectedActionDigest',
])

/** Remote handshake response returned by the authorized remote surface (`packages/ui`). */
export interface RemoteHandshakeResponseV1 {
  readonly apiVersion: string
  readonly supportedRange: string
  readonly principalId: string
  readonly mode: 'personal' | 'organization'
}

/** Identity-free command payload accepted by `ExampleCustomClient.submitCommand`. */
export interface RemoteCommandPayloadV1 {
  /** Optional decision action (`approve`, `deny`, `answer`). */
  readonly action?: 'approve' | 'deny' | 'answer'
  /** Optional human-readable rationale. */
  readonly reason?: string
  /** Optional free-text content or answer. */
  readonly content?: string
  /** Optional correlation request ID. */
  readonly requestId?: string
  /** Optional decision revision for CAS. */
  readonly revision?: number
  /** Optional canonical action digest for CAS. */
  readonly expectedActionDigest?: string
}

/** Supported subscription topics exposed by `packages/ui`. */
export type RemoteSubscriptionTopicV1 = '/sessions' | '/organization' | '/decisions'

/** Event envelope received from `ExampleCustomClient.subscribe`. */
export interface RemoteSubscriptionEventV1 {
  readonly topic: RemoteSubscriptionTopicV1
  readonly event: unknown
}

/** Minimal transport abstraction implemented by HTTP/WebSocket or in-memory test harnesses. */
export interface RemoteSurfaceTransportV1 {
  handshake(authToken: string | null): Promise<ResultV1<RemoteHandshakeResponseV1>>
  query<T = unknown>(
    path: string,
    authToken: string | null,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<ResultV1<T>>
  command<T = unknown>(
    path: string,
    authToken: string | null,
    payload: RemoteCommandPayloadV1,
  ): Promise<ResultV1<T>>
  subscribe?(
    topic: RemoteSubscriptionTopicV1,
    authToken: string | null,
    listener: (event: RemoteSubscriptionEventV1) => void,
    onInvalidated?: (error: ConductableErrorV1) => void,
  ): Promise<ResultV1<Disposer>>
}

/** Configuration for `ExampleCustomClient`. */
export interface ExampleCustomClientConfig {
  /** Authorized remote surface transport (must default to loopback on host). */
  readonly transport: RemoteSurfaceTransportV1
  /** Operator-supplied auth token (never logged or echoed in errors). */
  readonly authToken: string | null
  /** Semver range of the remote API expected by this client (defaults to `'^1.0.0'`). */
  readonly apiRange?: string
}

/** Error returned when remote API negotiation fails (`INCOMPATIBLE_API_VERSION`, ADR-0009 §1). */
export interface IncompatibleApiVersionErrorV1 {
  readonly code: 'INCOMPATIBLE_API_VERSION'
  readonly message: string
  readonly retryable: false
  readonly details: {
    readonly clientRange: string
    readonly serverVersion: string
    readonly serverSupportedRange: string
  }
}

/** Validates that a command payload is a plain object containing only allowlisted `RemoteCommandPayloadV1` keys. */
function validateCommandPayload(payload: unknown): ConductableErrorV1 | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return conductableError('INVALID', 'command payload must be a plain object')
  }
  for (const key of Object.keys(payload as Record<string, unknown>)) {
    if (!ALLOWED_COMMAND_KEYS.has(key)) {
      return conductableError(
        'INVALID',
        `unexpected command payload field "${key}" (only ${[...ALLOWED_COMMAND_KEYS].join(', ')} are allowed)`,
      )
    }
  }
  return null
}

/**
 * Independent custom client illustrating version-negotiated, authenticated interaction with
 * conductable's remote surface (`EXT-02`, `E06`, `E07`).
 */
export class ExampleCustomClient {
  readonly #transport: RemoteSurfaceTransportV1
  readonly #authToken: string | null
  readonly #apiRange: string
  #connected: RemoteHandshakeResponseV1 | null = null

  constructor(config: ExampleCustomClientConfig) {
    this.#transport = config.transport
    this.#authToken = config.authToken
    this.#apiRange = config.apiRange ?? EXAMPLE_CLIENT_API_RANGE
  }

  /**
   * Performs authenticated handshake and verifies `server.apiVersion` satisfies `apiRange`.
   * Clears any previously negotiated connection state before reconnecting so a failed
   * renegotiation never leaves stale authorization active.
   */
  async connect(): Promise<
    ResultV1<RemoteHandshakeResponseV1> | { readonly ok: false; readonly error: IncompatibleApiVersionErrorV1 }
  > {
    this.#connected = null

    if (!this.#authToken || this.#authToken.trim().length === 0) {
      return fail(
        conductableError('FORBIDDEN', 'missing authentication token for remote surface handshake', {
          remoteCode: 'UNAUTHENTICATED',
        }),
      )
    }

    const res = await this.#transport.handshake(this.#authToken)
    if (!res.ok) return res

    if (!satisfiesApiRange(res.value.apiVersion, this.#apiRange)) {
      return {
        ok: false,
        error: {
          code: 'INCOMPATIBLE_API_VERSION',
          message: `remote surface version ${res.value.apiVersion} does not satisfy client range ${this.#apiRange}`,
          retryable: false,
          details: {
            clientRange: this.#apiRange,
            serverVersion: res.value.apiVersion,
            serverSupportedRange: res.value.supportedRange,
          },
        },
      }
    }

    this.#connected = res.value
    return ok(res.value)
  }

  /** Returns the negotiated handshake metadata, or null if not connected. */
  get connection(): RemoteHandshakeResponseV1 | null {
    return this.#connected
  }

  /** Queries state from the remote surface as the authenticated human principal. */
  async queryState<T = unknown>(
    path: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<ResultV1<T>> {
    const guard = this.#requireConnected()
    if (guard) return fail(guard)
    return this.#transport.query<T>(path, this.#authToken, params)
  }

  /**
   * Submits an identity-free authenticated command or decision response.
   * Rejects any payload containing caller-identity fields (`actorId`, `senderId`, etc.)
   * with `INVALID` before touching the transport.
   */
  async submitCommand<T = unknown>(
    path: string,
    payload: RemoteCommandPayloadV1,
  ): Promise<ResultV1<T>> {
    const guard = this.#requireConnected()
    if (guard) return fail(guard)
    const payloadError = validateCommandPayload(payload)
    if (payloadError) return fail(payloadError)
    return this.#transport.command<T>(path, this.#authToken, payload)
  }

  /**
   * Subscribes to live events on `topic` as the authenticated bound principal.
   * When the underlying binding is invalidated (`FORBIDDEN`), clears connection state and invokes
   * `onInvalidated`.
   */
  async subscribe(
    topic: RemoteSubscriptionTopicV1,
    listener: (event: RemoteSubscriptionEventV1) => void,
    onInvalidated?: (error: ConductableErrorV1) => void,
  ): Promise<ResultV1<Disposer>> {
    const guard = this.#requireConnected()
    if (guard) return fail(guard)
    if (!this.#transport.subscribe) {
      return fail(conductableError('UNSUPPORTED', 'remote surface transport does not support subscriptions'))
    }
    return this.#transport.subscribe(topic, this.#authToken, listener, (err) => {
      if (err.code === 'FORBIDDEN') {
        this.#connected = null
      }
      onInvalidated?.(err)
    })
  }

  /** Clears local connection state on disconnect. */
  disconnect(): void {
    this.#connected = null
  }

  #requireConnected(): ConductableErrorV1 | null {
    if (this.#connected) return null
    return conductableError('CONFLICT', 'client is not connected; call connect() before issuing queries or commands')
  }
}
