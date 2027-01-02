/**
 * HTTP webhook envelope verification, AES-256-CBC decryption, Verification Token check, and
 * structured payload parsing for `@conductable/channel-feishu` (ADR-0013 §§A.2, A.3).
 */
import type { ConductableErrorCode } from '@conductable/api-v1/common'
import {
  type FeishuNonceCache,
  constantTimeStringEqual,
  decryptFeishuPayload,
  verifyFeishuWebhookSignature,
} from './crypto.js'
import type {
  FeishuCardActionValue,
  FeishuHttpWebhookInput,
  FeishuInboundEvent,
} from './runtime.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Parse and validate a structured interactive card action payload (revision is a nonnegative safe integer). */
export function parseCardActionValue(raw: unknown): FeishuCardActionValue | undefined {
  if (!isRecord(raw)) return undefined
  const decisionId = raw['decisionId']
  const revision = raw['revision']
  const actionDigest = raw['actionDigest']
  const action = raw['action']
  if (typeof decisionId !== 'string' || decisionId.trim().length === 0) return undefined
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined
  if (typeof actionDigest !== 'string' || actionDigest.trim().length === 0) return undefined
  if (action !== 'approve' && action !== 'deny' && action !== 'answer') return undefined
  const answer = typeof raw['answer'] === 'string' ? raw['answer'] : undefined
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined
  return {
    decisionId,
    revision,
    actionDigest,
    action,
    ...(answer !== undefined ? { answer } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/** Parse a decrypted Feishu webhook JSON payload and verify its Verification Token and optional `header.app_id`. */
export function parseDecryptedFeishuWebhookPayload(
  decryptedJson: string,
  expectedVerificationToken: string,
  expectedAppId: string,
  sequence?: number,
): { readonly ok: true; readonly event: FeishuInboundEvent } | { readonly ok: false; readonly reason: string } {
  let payload: unknown
  try {
    payload = JSON.parse(decryptedJson)
  } catch {
    return { ok: false, reason: 'decrypted Feishu webhook body is not valid JSON' }
  }
  if (!isRecord(payload)) {
    return { ok: false, reason: 'decrypted Feishu webhook body must be an object' }
  }

  const header = isRecord(payload['header']) ? payload['header'] : undefined
  const token =
    typeof header?.['token'] === 'string'
      ? header['token']
      : typeof payload['token'] === 'string'
        ? payload['token']
        : ''
  if (!constantTimeStringEqual(token, expectedVerificationToken)) {
    return { ok: false, reason: 'Feishu webhook Verification Token mismatch' }
  }

  if (typeof header?.['app_id'] === 'string' && header['app_id'] !== expectedAppId) {
    return { ok: false, reason: 'Feishu webhook header.app_id mismatch' }
  }

  const eventType = typeof header?.['event_type'] === 'string' ? header['event_type'] : ''
  const eventId = typeof header?.['event_id'] === 'string' ? header['event_id'] : ''
  const eventObj = isRecord(payload['event']) ? payload['event'] : undefined
  if (!eventId || !eventObj) {
    return { ok: false, reason: 'Feishu webhook payload missing header.event_id or event object' }
  }

  if (eventType === 'im.message.receive_v1') {
    const senderObj = isRecord(eventObj['sender']) ? eventObj['sender'] : undefined
    const senderIdObj = isRecord(senderObj?.['sender_id']) ? senderObj['sender_id'] : undefined
    const openId = typeof senderIdObj?.['open_id'] === 'string' ? senderIdObj['open_id'] : undefined
    const senderType = typeof senderObj?.['sender_type'] === 'string' ? senderObj['sender_type'] : undefined
    const msgObj = isRecord(eventObj['message']) ? eventObj['message'] : undefined
    const chatId = typeof msgObj?.['chat_id'] === 'string' ? msgObj['chat_id'] : undefined
    const chatType = typeof msgObj?.['chat_type'] === 'string' ? msgObj['chat_type'] : undefined
    const messageType = typeof msgObj?.['message_type'] === 'string' ? msgObj['message_type'] : undefined
    const content = typeof msgObj?.['content'] === 'string' ? msgObj['content'] : ''
    return {
      ok: true,
      event: {
        kind: 'im.message.receive_v1',
        eventId,
        ...(sequence !== undefined ? { sequence } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(chatType !== undefined ? { chatType } : {}),
        ...(messageType !== undefined ? { messageType } : {}),
        sender: {
          ...(openId !== undefined ? { openId } : {}),
          ...(senderType !== undefined ? { senderType } : {}),
        },
        content,
      },
    }
  }

  if (eventType === 'card.action.trigger') {
    const operatorObj = isRecord(eventObj['operator']) ? eventObj['operator'] : undefined
    const operatorOpenId = typeof operatorObj?.['open_id'] === 'string' ? operatorObj['open_id'] : undefined
    const contextObj = isRecord(eventObj['context']) ? eventObj['context'] : undefined
    const chatId = typeof contextObj?.['open_chat_id'] === 'string' ? contextObj['open_chat_id'] : undefined
    const actionObj = isRecord(eventObj['action']) ? eventObj['action'] : undefined
    const actionValue = parseCardActionValue(actionObj?.['value'])
    if (!actionValue) {
      return { ok: false, reason: 'Feishu card.action.trigger missing valid structured action.value' }
    }
    return {
      ok: true,
      event: {
        kind: 'card.action.trigger',
        eventId,
        ...(sequence !== undefined ? { sequence } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(operatorOpenId !== undefined ? { operatorOpenId } : {}),
        actionValue,
      },
    }
  }

  return { ok: false, reason: `unsupported Feishu event_type: ${eventType || '(missing)'}` }
}

/** Dependencies for `verifyAndParseFeishuWebhook`. */
export interface FeishuWebhookVerificationContext {
  readonly appId: string
  readonly encryptKey?: string
  readonly verificationToken?: string
  readonly maxSkewSeconds: number
  readonly nonceCache: FeishuNonceCache
  readonly clock: () => number
}

/** Result of full HTTP webhook verification and parsing. */
export type FeishuWebhookParseResult =
  | { readonly ok: true; readonly event: FeishuInboundEvent }
  | { readonly ok: false; readonly code: ConductableErrorCode; readonly message: string }

/**
 * Enforce ADR-0013 §A.2 HTTP webhook verification order:
 * 1) configured secrets, 2) `{ encrypt }` envelope, 3) SHA-256 signature & freshness,
 * 4) fail-closed full-window nonce cache, 5) AES-256-CBC decrypt, 6) Verification Token & parse.
 */
export function verifyAndParseFeishuWebhook(
  input: FeishuHttpWebhookInput,
  ctx: FeishuWebhookVerificationContext,
): FeishuWebhookParseResult {
  if (!ctx.encryptKey || !ctx.verificationToken) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'Feishu HTTP webhook requires configured encryptKey and verificationToken',
    }
  }

  let envelope: unknown
  try {
    envelope = JSON.parse(input.rawBody)
  } catch {
    return { ok: false, code: 'FORBIDDEN', message: 'Feishu HTTP webhook body is not valid JSON' }
  }
  if (!isRecord(envelope) || typeof envelope['encrypt'] !== 'string' || envelope['encrypt'].length === 0) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'Feishu HTTP webhook requires encrypted { encrypt } body (ADR-0013 §A.2)',
    }
  }

  const sigResult = verifyFeishuWebhookSignature({
    timestamp: input.timestamp,
    nonce: input.nonce,
    encryptKey: ctx.encryptKey,
    rawBody: input.rawBody,
    signatureHex: input.signatureHex,
    nowMs: ctx.clock(),
    maxSkewSeconds: ctx.maxSkewSeconds,
  })
  if (!sigResult.ok) {
    return { ok: false, code: 'FORBIDDEN', message: sigResult.reason }
  }

  const nonceRes = ctx.nonceCache.consume(input.nonce, sigResult.timestampSec, ctx.clock())
  if (!nonceRes.ok) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message:
        nonceRes.reason === 'replay'
          ? 'Feishu webhook nonce replay detected'
          : 'Feishu webhook nonce cache full (fail closed)',
    }
  }

  const decrypted = decryptFeishuPayload(envelope['encrypt'], ctx.encryptKey)
  if (!decrypted) {
    return { ok: false, code: 'FORBIDDEN', message: 'Feishu webhook payload decryption failed' }
  }

  const parsedEvent = parseDecryptedFeishuWebhookPayload(
    decrypted,
    ctx.verificationToken,
    ctx.appId,
    input.sequence,
  )
  if (!parsedEvent.ok) {
    return { ok: false, code: 'FORBIDDEN', message: parsedEvent.reason }
  }

  return { ok: true, event: parsedEvent.event }
}
