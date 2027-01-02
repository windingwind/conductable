/**
 * Credentials accepted by `AccessServiceV1.authenticate` (ADR-0007 §3). Each kind names the ingress
 * that can vouch for it; only `localOwner` is verified by the access service itself. Credentials are
 * secret: they never enter DTOs, ledgers, events, traces or error messages.
 */
import { conductableError, fail, isNonEmptyString, ok, validateStrictObject, type Brand, type ResultV1 } from '../common/index.js'

/** Identifier of a registered ingress verifier (e.g. agent-tools, a channel adapter, the DSH tool adapter, UI). */
export type IngressId = Brand<string, 'IngressId'>

/** Default ingress id for `@conductable/ui` remote and UI connections (ADR-0007 §3, D326 PI-02). */
export const REMOTE_UI_INGRESS_ID = 'ui-remote' as IngressId

/** Local owner secret: random, created on first start in the profile data directory (mode 0600). */
export interface LocalOwnerCredentialV1 {
  /** Credential discriminant. */
  readonly kind: 'localOwner'
  /** The owner secret read from the profile data directory. */
  readonly secret: string
}

/** Endpoint binding credential minted by an ingress for one endpoint, participant and epoch (ADR-0006 §5). */
export interface EndpointBindingCredentialV1 {
  /** Credential discriminant. */
  readonly kind: 'endpointBinding'
  /** Ingress that minted the credential and verifies it. */
  readonly ingressId: IngressId
  /** Opaque bearer token presented by the external caller. */
  readonly token: string
}

/** Platform identity a channel adapter verified on an authenticated connection (Telegram, Discord, Feishu/Lark, UI). */
export interface ChannelIdentityCredentialV1 {
  /** Credential discriminant. */
  readonly kind: 'channelIdentity'
  /** Channel adapter that verified the identity. */
  readonly ingressId: IngressId
  /** Opaque, adapter-issued assertion of the verified platform identity. */
  readonly assertion: string
}

/** DSH native tool call context; refused when absent (ADR-0007 §3). Live host object, never serialized. */
export interface HostCallCredentialV1 {
  /** Credential discriminant. */
  readonly kind: 'hostCall'
  /** Ingress adapter that registered the native tools and interprets the context. */
  readonly ingressId: IngressId
  /** Host-supplied call context (e.g. DSH `ToolExecution`), passed through untouched. */
  readonly context: unknown
}

/** Remote or UI connection credential verified by a UI ingress (ADR-0007 §3, D326 PI-02). */
export interface RemoteUiCredentialV1 {
  /** Credential discriminant. */
  readonly kind: 'remoteUi'
  /** UI or remote ingress verifier that verifies the credential. */
  readonly ingressId: IngressId
  /** Opaque bearer token presented by the remote or UI caller. */
  readonly token: string
}

/** Every credential accepted by `AccessServiceV1.authenticate`. */
export type AccessCredentialV1 =
  | LocalOwnerCredentialV1
  | EndpointBindingCredentialV1
  | ChannelIdentityCredentialV1
  | HostCallCredentialV1
  | RemoteUiCredentialV1

/** Credentials that a registered ingress verifier vouches for. */
export type IngressCredentialV1 = Exclude<AccessCredentialV1, LocalOwnerCredentialV1>

/** Credential kinds an ingress verifier may accept. */
export type IngressCredentialKind = IngressCredentialV1['kind']

const SECRET_FIELD: Readonly<Record<AccessCredentialV1['kind'], string>> = {
  localOwner: 'secret',
  endpointBinding: 'token',
  channelIdentity: 'assertion',
  hostCall: 'context',
  remoteUi: 'token',
}

function invalid(message: string): ResultV1<never> {
  return fail(conductableError('INVALID', message))
}

/**
 * Strictly validates an `AccessCredentialV1` shape. Error messages name fields only and never echo
 * secret values or unknown kinds. Validity of the secret itself is decided by `authenticate`.
 */
export function validateAccessCredential(value: unknown): ResultV1<AccessCredentialV1> {
  const head = validateStrictObject(value, ['kind', 'secret', 'ingressId', 'token', 'assertion', 'context'], 'credential')
  if (!head.ok) return invalid('credential must be a plain object with known fields only')
  const rec = head.value
  const kind = rec['kind']
  if (typeof kind !== 'string' || !Object.hasOwn(SECRET_FIELD, kind)) return invalid('credential.kind is not a known credential kind')
  const secretField = SECRET_FIELD[kind as AccessCredentialV1['kind']]
  const allowed = kind === 'localOwner' ? ['kind', 'secret'] : ['kind', 'ingressId', secretField]
  if (Object.keys(rec).some(k => !allowed.includes(k))) return invalid(`credential fields do not match kind '${kind}'`)
  if (kind !== 'localOwner' && !isNonEmptyString(rec['ingressId'])) return invalid('credential.ingressId must be a non-empty string')
  if (kind !== 'hostCall' && !isNonEmptyString(rec[secretField])) return invalid(`credential.${secretField} must be a non-empty string`)
  if (kind === 'hostCall' && rec['context'] === undefined) return invalid('credential.context is required')
  return ok(rec as unknown as AccessCredentialV1)
}
