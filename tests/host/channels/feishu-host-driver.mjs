/**
 * Real-DSH-host driver plugin for `@conductable/channel-feishu` lifecycle, restart cursor/dedupe
 * & correlation continuity, encrypted HTTP webhook rejection, and 4-secret canary isolation
 * (ADR-0013 §§A.4, A.5, A.7, R06, R08, D315).
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ACCESS_SERVICE_KEY } from '../../../packages/api-v1/lib/access/index.js'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { MESSAGING_SERVICE_KEY } from '../../../packages/api-v1/lib/messaging/index.js'
import * as feishuPlugin from '../../../packages/channel-feishu/lib/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/lib/index.js'

const {
  FakeFeishuApiClient,
  createFeishuChannelRuntime,
  resolveFeishuDbPath,
} = feishuPlugin

export const name = 'conductable-feishu-host-driver'

export const inject = {
  [ACCESS_SERVICE_KEY]: { required: true },
  [MESSAGING_SERVICE_KEY]: { required: true },
}

function appendTrace(tracePath, record) {
  mkdirSync(dirname(tracePath), { recursive: true })
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    const code = res?.error?.code ?? 'UNKNOWN'
    const err = new Error(`${label} failed: ${code}`)
    err.code = code
    throw err
  }
  return res.value
}

function sampleMsg(id, text) {
  return {
    id,
    from: 'p_agent',
    fromBindingEpoch: 1,
    to: 'p_human_fs',
    scopeId: 'scope_host_fs',
    correlationId: `corr_${id}`,
    kind: 'direct',
    content: [{ kind: 'text', text }],
    delivery: 'wake',
    priority: 0,
    hopCount: 0,
    createdAt: '2027-01-01T00:00:00.000Z',
  }
}

function assertIngressRegistered(access, ingressId) {
  let threwConflict = false
  let disposer
  try {
    disposer = access.register('ingress', {
      id: ingressId,
      accepts: ['channelIdentity'],
      verify: async () => undefined,
    })
  } catch (err) {
    threwConflict = err?.code === 'CONFLICT'
  } finally {
    if (disposer) disposer()
  }
  if (!threwConflict) {
    throw new Error(`expected host-installed ingress '${ingressId}' to already be registered`)
  }
}

function assertEndpointRegistered(messaging, transportId) {
  let threwConflict = false
  let disposer
  try {
    disposer = messaging.register('endpoint', {
      id: transportId,
      deliver: async () => [],
    })
  } catch (err) {
    threwConflict = err?.code === 'CONFLICT'
  } finally {
    if (disposer) disposer()
  }
  if (!threwConflict) {
    throw new Error(`expected host-installed endpoint transport '${transportId}' to already be registered`)
  }
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_FEISHU_HOST_TRACE
  const phase = process.env.CONDUCTABLE_FEISHU_HOST_PHASE ?? 'boot1'
  const appSecretCanary = process.env.CONDUCTABLE_HOST_FS_APP_SECRET ?? ''
  const verifyTokCanary = process.env.CONDUCTABLE_HOST_FS_VERIFY_TOKEN ?? ''
  const encryptKeyCanary = process.env.CONDUCTABLE_HOST_FS_ENCRYPT_KEY ?? ''
  const tenantTokCanary = process.env.CONDUCTABLE_HOST_FS_TENANT_TOKEN ?? ''

  if (!tracePath) return

  const run = async () => {
    const fsDbPath = resolveFeishuDbPath(ctx)
    appendTrace(tracePath, { event: 'driver/start', phase, fsDbPath })

    const access = ctx.get(ACCESS_SERVICE_KEY)
    const messaging = ctx.get(MESSAGING_SERVICE_KEY)

    // Prove the host-installed @conductable/channel-feishu plugin actually activated and registered
    // its ingress verifier and endpoint transport; removing it from the host patch fails here.
    assertIngressRegistered(access, 'channel-feishu')
    assertEndpointRegistered(messaging, 'feishu')

    const dshPath = ctx.get('dshPath')
    const profileContext = ctx.get('profileContext')
    const secretPath = dshPath('data', 'profiles', profileContext.name, 'conductable-session', 'owner.secret')
    const ownerSecret = readFileSync(secretPath, 'utf8').trim()
    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
      'authenticate(localOwner)',
    )

    const fakeFs = new FakeFeishuApiClient(tenantTokCanary)

    if (phase === 'boot1') {
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('host_fs_setup'),
          changes: [
            { kind: 'createScope', id: 'scope_host_fs', name: 'Host Feishu Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Host Agent' },
            { kind: 'createParticipant', id: 'p_human_fs', participantKind: 'human', name: 'Host Feishu Human' },
            { kind: 'grantCapability', id: 'g_fs_send', principalId: 'p_human_fs', capability: 'messaging.send', scopeId: 'scope_host_fs' },
            { kind: 'grantCapability', id: 'g_ag_read', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_host_fs' },
          ],
        }),
        'commit(setup)',
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('host_fs_bind_human'),
          participantId: 'p_human_fs',
          endpointRef: 'feishu:cli_hostA:ou_hosthuman_001',
        }),
        'bindEndpoint(feishu)',
      )

      const fsRt = createFeishuChannelRuntime({
        appId: 'cli_hostA',
        dbPath: fsDbPath,
        apiClient: fakeFs,
        access,
        ingressId: 'channel-feishu-host-driver',
        appSecretForRedaction: appSecretCanary,
        verificationToken: verifyTokCanary,
        encryptKey: encryptKeyCanary,
        defaultTargetParticipantId: 'p_agent',
        defaultScopeId: 'scope_host_fs',
      })
      const unregFs = access.register('ingress', fsRt.ingressVerifier)

      try {
        // 1. Unencrypted HTTP webhook rejected with FORBIDDEN before dedupe/cursor
        const badWebhook = await fsRt.handleHttpWebhook({
          timestamp: String(Math.floor(Date.now() / 1000)),
          nonce: 'n_unenc',
          signatureHex: '0'.repeat(64),
          rawBody: JSON.stringify({ header: { event_id: 'evt_bad_http' }, event: {} }),
        })

        // 2. Mixed outbound batch: delivered + thrown canary-bearing error -> in_doubt (scrubbed!)
        fakeFs.enqueueResult({ kind: 'ok', messageId: 'om_host_00000001' })
        fakeFs.enqueueResult(
          new Error(`feishu boom ${appSecretCanary} ${verifyTokCanary} ${encryptKeyCanary} Bearer ${tenantTokCanary}`),
        )
        const delivery = await fsRt.transport.deliver(
          { providerId: 'feishu', accountId: 'cli_hostA:ou_hosthuman_001' },
          {
            members: [
              { deliveryId: 'del_fs_ok', message: sampleMsg('m_fs_1', 'hello feishu') },
              { deliveryId: 'del_fs_err', message: sampleMsg('m_fs_2', 'canary error') },
            ],
          },
        )

        // 3. Cursor watermark test: 701 succeeds, 702 fails UNAVAILABLE (missing callback), 703 succeeds -> cursor stays 701
        const r701 = await fsRt.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_host_701',
          sequence: 701,
          sender: { openId: 'ou_hosthuman_001', senderType: 'user' },
          content: JSON.stringify({ text: `host msg 701 ${appSecretCanary} ${verifyTokCanary}` }),
        })
        const r702 = await fsRt.handleInboundEvent({
          kind: 'card.action.trigger',
          eventId: 'evt_host_702',
          sequence: 702,
          operatorOpenId: 'ou_hosthuman_001',
          actionValue: { decisionId: 'dec_host_1', revision: 0, actionDigest: 'sha256:h1', action: 'approve' },
        })
        const r703 = await fsRt.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_host_703',
          sequence: 703,
          sender: { openId: 'ou_hosthuman_001', senderType: 'user' },
          content: JSON.stringify({ text: `host msg 703 ${encryptKeyCanary} ${tenantTokCanary}` }),
        })

        appendTrace(tracePath, {
          event: 'probe/done',
          phase,
          badWebhookCode: badWebhook.kind === 'rejected' ? badWebhook.code : badWebhook.kind,
          deliveryKinds: delivery.map((d) => d.receipt.kind),
          r701Kind: r701.kind,
          r702Code: r702.kind === 'rejected' ? r702.code : r702.kind,
          r703Kind: r703.kind,
          cursorBoot1: fsRt.getLastSequence(),
        })
      } finally {
        unregFs()
        fsRt.dispose()
      }
      return
    }

    // boot2: restart over same DSH_HOME -> verify SQLite correlation, cursor still 701, retry 702 advances to 703, replay 703 is duplicate
    const fsRt2 = createFeishuChannelRuntime({
      appId: 'cli_hostA',
      dbPath: fsDbPath,
      apiClient: fakeFs,
      access,
      ingressId: 'channel-feishu-host-driver',
      appSecretForRedaction: appSecretCanary,
      verificationToken: verifyTokCanary,
      encryptKey: encryptKeyCanary,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_host_fs',
      onDecisionCallback: async () => ({ ok: true, value: { settled: true } }),
    })
    const unregFs2 = access.register('ingress', fsRt2.ingressVerifier)

    try {
      const recOk = await fsRt2.transport.reconcile('del_fs_ok', {
        providerId: 'feishu',
        accountId: 'cli_hostA:ou_hosthuman_001',
      })
      const recCrossApp = await fsRt2.transport.reconcile('del_fs_ok', {
        providerId: 'feishu',
        accountId: 'cli_hostB:ou_hosthuman_001',
      })
      const cursorBeforeRetry = fsRt2.getLastSequence()
      const replay703 = await fsRt2.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_host_703',
        sequence: 703,
        sender: { openId: 'ou_hosthuman_001', senderType: 'user' },
        content: JSON.stringify({ text: 'replay 703' }),
      })
      const retry702 = await fsRt2.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_host_702',
        sequence: 702,
        operatorOpenId: 'ou_hosthuman_001',
        actionValue: { decisionId: 'dec_host_1', revision: 0, actionDigest: 'sha256:h1', action: 'approve' },
      })
      const cursorAfterRetry = fsRt2.getLastSequence()

      appendTrace(tracePath, {
        event: 'probe/done',
        phase,
        reconcileOkKind: recOk.kind,
        reconcileOkReceiptId: recOk.kind === 'delivered' ? recOk.externalReceiptId : null,
        reconcileCrossAppKind: recCrossApp.kind,
        cursorBeforeRetry,
        replay703Kind: replay703.kind,
        retry702Kind: retry702.kind,
        cursorAfterRetry,
      })
    } finally {
      unregFs2()
      fsRt2.dispose()
    }
  }

  run().catch((err) => {
    appendTrace(tracePath, {
      event: 'probe/error',
      phase,
      message: err instanceof Error ? err.message : String(err),
    })
  })
}
