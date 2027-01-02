/**
 * Canonical Feishu / Lark `EndpointRef` and `EndpointAddressV1.accountId` parsers
 * (ADR-0013 §§A.3, A.5, A.6; `P30-04`, `AUTH-02`).
 *
 * Canonical EndpointRef format: `feishu:<appId>:<openId>`
 * Canonical EndpointAddressV1.accountId format: `<appId>:<openId>`
 *
 * Only app-scoped `ou_*` open_ids are accepted as human identity; `oc_*` chat IDs, `om_*` message
 * IDs, `on_*` union IDs, and reserved container tokens are rejected.
 */
import { conductableError } from '@conductable/api-v1/common'
import { parseChannelEndpointRef, type EndpointRef } from '@conductable/api-v1/organization'

/** App-scoped Feishu/Lark user open_id pattern. */
export const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/
/** Feishu/Lark chat_id pattern (routing destination only; never human identity). */
export const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{8,128}$/
/** Feishu/Lark message_id pattern returned by IM v1 send API. */
export const FEISHU_MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{8,128}$/
/** Safe printable app identifier segment (matches `@conductable/api-v1/organization`). */
const FEISHU_APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Parsed canonical Feishu endpoint reference. */
export interface ParsedFeishuEndpointRef {
  readonly platform: 'feishu'
  readonly appId: string
  readonly openId: string
}

/** Parsed app-qualified Feishu `EndpointAddressV1.accountId` (`<appId>:<openId>`). */
export interface ParsedFeishuAccountId {
  readonly appId: string
  readonly openId: string
}

/**
 * Build a canonical `feishu:<appId>:<openId>` endpoint reference.
 * Throws `ConductableErrorV1('INVALID')` for invalid app IDs or non-`ou_*` identifiers.
 */
export function buildFeishuEndpointRef(appId: string, verifiedOpenId: string): EndpointRef {
  const candidate = `feishu:${appId}:${verifiedOpenId}`
  const parsed = parseChannelEndpointRef(candidate)
  if (!parsed || parsed.platform !== 'feishu') {
    throw conductableError(
      'INVALID',
      'Feishu EndpointRef requires valid appId and ou_* open_id (oc_* chat_id, om_* message_id, on_* union_id forbidden)',
    )
  }
  return candidate
}

/**
 * Parse and validate a canonical `feishu:<appId>:<openId>` endpoint reference.
 * Returns `undefined` if the string does not strictly match the canonical format.
 */
export function parseFeishuEndpointRef(ref: string): ParsedFeishuEndpointRef | undefined {
  const parsed = parseChannelEndpointRef(ref)
  if (!parsed || parsed.platform !== 'feishu') return undefined
  return { platform: 'feishu', appId: parsed.botOrAppId, openId: parsed.platformUserId }
}

/**
 * Parse an app-qualified Feishu `EndpointAddressV1.accountId` of the form `<appId>:<openId>`.
 * Rejects bare `openId` values, `oc_*` chat IDs, and malformed strings.
 */
export function parseFeishuAccountId(accountId: string): ParsedFeishuAccountId | undefined {
  const parts = accountId.split(':')
  if (parts.length !== 2) return undefined
  const [appId, openId] = parts
  if (!appId || !openId) return undefined
  if (!FEISHU_APP_ID_RE.test(appId) || !FEISHU_OPEN_ID_RE.test(openId)) return undefined
  const parsed = parseChannelEndpointRef(`feishu:${appId}:${openId}`)
  if (!parsed || parsed.platform !== 'feishu') return undefined
  return { appId: parsed.botOrAppId, openId: parsed.platformUserId }
}
