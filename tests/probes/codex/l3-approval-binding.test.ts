/**
 * L3 real-model Codex probe: native approval round trip with parameter binding
 * (`actionDigest`, `generation`, and `nativeRequestId`) over `session.toolAttachment`.
 *
 * Uses only dedicated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`). Reports `NOT_VERIFIED`
 * cleanly into `artifacts/evidence/PROV-02/<timestamp>/` when credentials are absent.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type { BindingId, ParticipantId } from '../../../packages/api-v1/src/organization/index.js'
import {
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import { P0AProbeBroker } from './p0-a-broker.js'
import {
  checkL3CodexPreflight,
  createIsolatedCodexProvider,
  formatProbeCommand,
  L3ProbeError,
  PINNED_CODEX_VERSION,
  verifyNativeApprovalPayloadAndDigest,
  waitForEvent,
  writeL3Evidence,
} from './l3-codex-harness.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/l3-codex-approval-binding')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const CASE_ID = 'l3-approval-binding'
const PROBE_FILE = 'tests/probes/codex/l3-approval-binding.test.ts'

describe('L3(codex): real-model native approval round trip with parameter binding', () => {
  it('verifies native payload arguments and digest sensitivity, rejects mismatched digest/generation, then accepts exact bound approval', async (ctx) => {
    const preflight = checkL3CodexPreflight()
    const command = formatProbeCommand(PROBE_FILE, preflight.testCodexHome)
    const expected = {
      codexVersion: PINNED_CODEX_VERSION,
      nativePayloadCarriesArgs: true,
      mapperDigestSensitiveToTo: true,
      mapperDigestSensitiveToBody: true,
      digestMismatchRejected: true,
      wrongGenerationRejected: true,
      sideEffectsBeforeApproval: 0,
      exactApprovalAccepted: true,
      approvedDeliveries: 1,
    }

    if (!preflight.ready) {
      writeL3Evidence({
        caseId: CASE_ID,
        status: 'NOT_VERIFIED',
        credentialsPresent: false,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual: { ready: false, reason: preflight.reason },
        notes: preflight.reason,
      })
      ctx.skip(preflight.reason)
      return
    }

    const broker = new P0AProbeBroker()
    const brokerUrl = await broker.start()
    const binding = broker.issueBinding('l3-approval-sender', 1)

    const { provider, rawTraces } = createIsolatedCodexProvider({
      instanceId: 'codex:l3-approval-binding',
      codexVersion: preflight.versions.codex ?? PINNED_CODEX_VERSION,
      testCodexHome: preflight.testCodexHome,
      workDir: WORK_DIR,
      logDir: LOG_DIR,
    })

    const actual: Record<string, unknown> = { codexVersion: preflight.versions.codex }
    let status: 'PASS' | 'FAIL' = 'FAIL'

    try {
      await provider.connect()

      const attachment = createResolvedToolAttachment(
        {
          bindingId: 'l3-bind-1' as BindingId,
          participantId: 'l3-approval-sender' as ParticipantId,
          toolsetRef: 'conductable-core' as ToolsetRef,
          capabilityProfileRef: 'default' as CapabilityProfileRef,
          epoch: 1,
        },
        {
          kind: 'mcp-stdio',
          serverName: 'conductable',
          command: process.execPath,
          args: [MCP_BRIDGE_PATH],
          env: {
            CONDUCTABLE_BROKER_URL: brokerUrl,
            CONDUCTABLE_BINDING_TOKEN: binding.token,
          },
        },
      )

      const created = await provider.create(
        {
          requestId: asRequestId('l3-ab-create-1'),
          workspace: { rootPath: WORK_DIR },
          title: 'conductable l3 approval binding probe',
        },
        { toolAttachment: attachment },
      )
      expect(created.status).toBe('accepted')
      const ref = created.data?.sessionRef
      if (!ref) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create()')

      const approvalOpened = waitForEvent(
        provider,
        'request.opened',
        (e) =>
          e.request.sessionRef.id === ref.id &&
          e.request.detail?.['serverName'] === 'conductable' &&
          e.request.detail?.['toolName'] === 'conductable_send_message',
      )
      const turnDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)

      const send = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-ab-send-1'),
        content:
          'Call the MCP tool conductable_send_message with to="l3-approval-target" and body="L3-BOUND-APPROVAL". Reply DONE after.',
      })
      expect(send.status).toBe('accepted')

      const pending = (await approvalOpened).request
      const bindingCheck = await verifyNativeApprovalPayloadAndDigest(
        rawTraces,
        pending.nativeRequestId,
        'l3-approval-target',
        'L3-BOUND-APPROVAL',
      )
      actual['nativePayloadCarriesArgs'] = bindingCheck.ok
      if (!bindingCheck.ok) {
        actual['bindingLimitation'] = bindingCheck.reason
        throw new L3ProbeError('MISSING_APPROVAL_ARGS', bindingCheck.reason)
      }
      actual['mapperDigestSensitiveToTo'] = bindingCheck.mapperDigestSensitiveToTo
      actual['mapperDigestSensitiveToBody'] = bindingCheck.mapperDigestSensitiveToBody
      expect(bindingCheck.mapperDigestSensitiveToTo).toBe(true)
      expect(bindingCheck.mapperDigestSensitiveToBody).toBe(true)

      const badDigest = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('l3-ab-bad-digest'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: `${pending.actionDigest}-mismatch`,
        generation: pending.generation,
        decision: { action: 'approve', decisionId: 'dec-bad-digest' },
      })
      actual['digestMismatchRejected'] = badDigest.status === 'rejected' && badDigest.error?.code === 'CONFLICT'
      expect(badDigest.status).toBe('rejected')
      expect(badDigest.error?.code).toBe('CONFLICT')

      const badGen = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('l3-ab-bad-gen'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: pending.actionDigest,
        generation: pending.generation + 1,
        decision: { action: 'approve', decisionId: 'dec-bad-gen' },
      })
      actual['wrongGenerationRejected'] = badGen.status === 'rejected'
      expect(badGen.status).toBe('rejected')

      actual['sideEffectsBeforeApproval'] = broker.getInbox('l3-approval-target').length
      expect(broker.getInbox('l3-approval-target')).toHaveLength(0)

      const exactApprove = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('l3-ab-approve'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: pending.actionDigest,
        generation: pending.generation,
        decision: { action: 'approve', decisionId: 'dec-l3-exact-1' },
      })
      actual['exactApprovalAccepted'] = exactApprove.status === 'accepted'
      expect(exactApprove.status).toBe('accepted')

      expect((await turnDone).outcome).toBe('completed')
      const inbox = broker.getInbox('l3-approval-target')
      actual['approvedDeliveries'] = inbox.length
      expect(inbox).toHaveLength(1)
      expect(inbox[0]?.from).toBe('l3-approval-sender')
      expect(inbox[0]?.body).toContain('L3-BOUND-APPROVAL')
      status = 'PASS'
    } finally {
      await provider.dispose()
      await broker.close()
      writeL3Evidence({
        caseId: CASE_ID,
        status,
        credentialsPresent: preflight.ready,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual,
        rawTraces,
        redactionCtx: { secrets: [{ value: binding.token, label: 'L3_BINDING_TOKEN' }] },
        notes: status === 'PASS'
          ? 'Real Codex L3 native approval round trip and parameter binding verified.'
          : 'Real Codex L3 approval binding probe failed; inspect redacted trace.',
      })
    }
  }, 180_000)
})
