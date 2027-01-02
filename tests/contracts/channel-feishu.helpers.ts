/**
 * Shared test helpers for `@conductable/channel-feishu` contract suites.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AccessCredentialV1,
  AccessServiceV1,
  BoundClientV1,
  IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import { conductableError, fail, ok } from '../../packages/api-v1/src/common/index.js'
import type { DeliveryId, MessageId, OutboundDeliveryV1 } from '../../packages/api-v1/src/messaging/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  encryptFeishuPayloadForTest,
  signFeishuWebhookForTest,
} from '../../packages/channel-feishu/src/index.js'

export function createTempDbTracker(): { makeTempDb: () => string; cleanup: () => void } {
  const dirs: string[] = []
  return {
    makeTempDb() {
      const dir = mkdtempSync(join(tmpdir(), 'conductable-feishu-contract-'))
      dirs.push(dir)
      return join(dir, 'channel.sqlite')
    },
    cleanup() {
      while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    },
  }
}

export function readAllSqliteBytes(dbPath: string): string {
  const parts: string[] = []
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    if (existsSync(file)) parts.push(readFileSync(file, 'utf8'))
  }
  return parts.join('\n')
}

export function makeMockAccess(options: {
  allowedEndpointRefs: ReadonlySet<string>
  onSend?: (req: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: ReturnType<typeof conductableError> }>
}): { access: AccessServiceV1; sentCommands: unknown[] } {
  let verifier: IngressVerifierV1 | undefined
  const sentCommands: unknown[] = []
  const access: AccessServiceV1 = {
    register(kind: string, target: unknown) {
      if (kind === 'ingress') verifier = target as IngressVerifierV1
      return () => {
        if (kind === 'ingress' && verifier === target) verifier = undefined
      }
    },
    async authenticate(credential: AccessCredentialV1) {
      if (credential.kind !== 'channelIdentity' || !verifier) {
        return fail(conductableError('FORBIDDEN', 'unregistered ingress'))
      }
      const verified = await verifier.verify(credential)
      if (!verified) return fail(conductableError('FORBIDDEN', 'invalid or replayed channel assertion'))
      if (!options.allowedEndpointRefs.has(verified.endpointRef)) {
        return fail(conductableError('NOT_FOUND', 'unbound endpoint'))
      }
      const client = {
        principal: { participantId: 'p_human_1' as ParticipantId, endpointRef: verified.endpointRef },
        messaging: {
          async command(_name: string, payload: unknown) {
            sentCommands.push(payload)
            if (options.onSend) return options.onSend(payload)
            return ok({ accepted: true })
          },
        },
      } as unknown as BoundClientV1
      return ok(client)
    },
  } as unknown as AccessServiceV1
  return { access, sentCommands }
}

export function makeOutbound(deliveryPrefix: string, texts: readonly string[]): OutboundDeliveryV1 {
  return {
    members: texts.map((text, idx) => ({
      deliveryId: (texts.length === 1 ? deliveryPrefix : `${deliveryPrefix}_${idx}`) as DeliveryId,
      message: {
        id: `msg_${deliveryPrefix}_${idx}` as MessageId,
        from: 'p_conductor' as ParticipantId,
        fromBindingEpoch: 1,
        to: 'p_human_1' as ParticipantId,
        scopeId: 'scope_root' as ScopeId,
        kind: 'direct' as const,
        content: [{ kind: 'text' as const, text }],
        delivery: 'wake' as const,
        state: 'accepted' as const,
        createdAt: 1_700_000_000_000 + idx,
      },
    })),
  } as unknown as OutboundDeliveryV1
}

export function buildSignedEncryptedWebhook(params: {
  payload: Record<string, unknown>
  encryptKey: string
  timestampSec: number
  nonce: string
}) {
  const encrypted = encryptFeishuPayloadForTest(JSON.stringify(params.payload), params.encryptKey)
  const rawBody = JSON.stringify({ encrypt: encrypted })
  const timestamp = String(params.timestampSec)
  const signatureHex = signFeishuWebhookForTest(timestamp, params.nonce, params.encryptKey, rawBody)
  return { timestamp, nonce: params.nonce, signatureHex, rawBody }
}
