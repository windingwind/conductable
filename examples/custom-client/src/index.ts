/**
 * @conductable/example-custom-client — independent external client built strictly on
 * `@conductable/api-v1` (R06 / R07 / EXT-02, COMP-02, COMP-03, ADR-0009).
 *
 * Constraints:
 * - Browser/Node-safe: zero Cordis, zero Node-only modules, zero host-internal imports.
 * - Connects exclusively through an authenticated, version-negotiated remote transport
 *   (loopback default; fails closed with `INCOMPATIBLE_API_VERSION` on range mismatch).
 * - Never embeds or echoes raw tokens or host filesystem paths in errors.
 */
import {
  conductableError,
  satisfiesApiRange,
  type ConductableErrorV1,
  type ResultV1,
  ok,
  fail,
} from '@conductable/api-v1/common'

export const name = 'conductable-example-custom-client'

/** Default versioned remote API range requested by `@conductable/example-custom-client`. */
export const EXAMPLE_CLIENT_API_RANGE = '^1.0.0'

/** Remote handshake response returned by the authorized remote surface (`packages/ui`). */
export interface RemoteHandshakeResponseV1 {
  readonly apiVersion: string
  readonly supportedRange: string
  readonly principalId: string
  readonly mode: 'personal' | 'organization'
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
    payload: Readonly<Record<string, unknown>>,
  ): Promise<ResultV1<T>>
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

  /** Performs authenticated handshake and verifies `server.apiVersion` satisfies `apiRange`. */
  async connect(): Promise<
    ResultV1<RemoteHandshakeResponseV1> | { readonly ok: false; readonly error: IncompatibleApiVersionErrorV1 }
  > {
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

  /** Submits an authenticated command or decision response (never supplies spoofed sender identity). */
  async submitCommand<T = unknown>(
    path: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<ResultV1<T>> {
    const guard = this.#requireConnected()
    if (guard) return fail(guard)
    return this.#transport.command<T>(path, this.#authToken, payload)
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
