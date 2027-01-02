/**
 * Composed real-DSH-host E04 scenario (`R05 DEC-01..03`, `E04`, spec p.36, ADR-0011).
 *
 * Boots the pinned official DSH 0.4.1-alpha.1 CLI in an isolated `DSH_HOME` under `artifacts/tmp/`,
 * mounts real `@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/coordination`, `@conductable/conductor`, and the Codex, DSH, and Claude decision
 * bridges, registers fake Telegram/Discord `EndpointTransportV1` transports, verifies all E04 +
 * `DEC-01..03` sub-criteria without fixed sleeps, and emits validated evidence.
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedDshHost, getDshVersion, type IsolatedDshHost } from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import { waitForHostRestartEvent, writeHostRestartPatch } from '../support/index.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const SESSION_PLUGIN = resolve(ROOT, 'packages/session/lib/index.js')
const ORG_PLUGIN = resolve(ROOT, 'packages/organization/lib/index.js')
const MSG_PLUGIN = resolve(ROOT, 'packages/messaging/lib/index.js')
const COORD_PLUGIN = resolve(ROOT, 'packages/coordination/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'e04-composed-driver.mjs')

describe('Composed real-DSH-host E04: nested conductors, two domain humans, and Codex/DSH/Claude decision bridges (R05 DEC-01..03)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it(
    'executes E04 + DEC-01..03 across real DSH host, nested conductors, fake channel transports, and Codex/DSH/Claude decision bridges, emitting structured evidence',
    async () => {
      expect(getDshVersion()).toBe('0.4.1-alpha.1')
      expect(existsSync(SESSION_PLUGIN), 'build @conductable/session first').toBe(true)
      expect(existsSync(ORG_PLUGIN), 'build @conductable/organization first').toBe(true)
      expect(existsSync(MSG_PLUGIN), 'build @conductable/messaging first').toBe(true)
      expect(existsSync(COORD_PLUGIN), 'build @conductable/coordination first').toBe(true)

      const host = await createIsolatedDshHost({ prefix: 'e04-composed', profile: 'web' })
      hosts.push(host)
      const tracePath = join(host.homeDir, 'e04-trace.jsonl')
      const patchPath = writeHostRestartPatch(
        host.homeDir,
        [
          { id: 'conductable-session', name: SESSION_PLUGIN },
          { id: 'conductable-organization', name: ORG_PLUGIN },
          {
            id: 'conductable-messaging',
            name: MSG_PLUGIN,
            config: { pollIntervalMs: 20, allowStandaloneWithoutGate: true },
          },
          { id: 'conductable-coordination', name: COORD_PLUGIN },
          { id: 'conductable-e04-composed-driver', name: DRIVER_PLUGIN },
        ],
        'e04-composed-patch.yml',
      )

      const boot = await host.boot({
        patches: [patchPath],
        timeoutMs: 45_000,
        extraEnv: { E04_COMPOSED_TRACE_FILE: tracePath },
      })

      try {
        const events = await waitForHostRestartEvent(tracePath, 'e04/pass', 30_000)
        const errEv = events.find(e => e.event === 'probe/error')
        expect(errEv, `e04 driver error: ${JSON.stringify(errEv)}`).toBeUndefined()
        const passEv = events.find(e => e.event === 'e04/pass')
        expect(passEv).toBeDefined()

        const dec01 = passEv?.['dec01'] as Record<string, unknown>
        const dec02 = passEv?.['dec02'] as Record<string, unknown>
        const dec03 = passEv?.['dec03'] as Record<string, unknown>
        const e04 = passEv?.['e04'] as Record<string, unknown>
        const e04Feishu = passEv?.['e04Feishu'] as Record<string, unknown>

        expect(dec01).toEqual({
          nestedConductorLevels: 2,
          lowLevelHandledByInnerConductor: true,
          serialEscalationPreservedDecisionId: true,
        })
        expect(dec02).toEqual({
          concurrentRevisionCasSingleWinner: true,
          staleActionDigestRefused: true,
          revokedApproverBlockedAndNeverRelayed: true,
        })
        expect(dec03).toEqual({
          codexBridgeAppliedExactlyOnce: true,
          dshBridgeAppliedExactlyOnce: true,
          claudeBridgeAppliedExactlyOnce: true,
          exactOnceCounts: {
            'nr-codex-low': 1,
            'nr-codex-sec': 1,
            'nr-codex-fin': 1,
            'nr-codex-ops': 1,
            'nr-dsh-sec': 1,
            'nr-claude-fin': 1,
          },
        })
        expect(e04).toEqual({
          securityHumanAccountId: '200001',
          billingHumanAccountId: '400001',
          opsHumanEndpointRef: 'feishu:cli_e04app01:ou_e04ops0001',
          telegramDeliveries: 2,
          discordDeliveries: 2,
          feishuDeliveries: 1,
        })
        expect(e04Feishu).toEqual({
          feishuEndpointRef: 'feishu:cli_e04app01:ou_e04ops0001',
          feishuDeliveries: 1,
          exactOnceDelivery: true,
          interactiveCardActionParsed: true,
          signatureMismatchRejected: true,
          signatureMismatchCode: 'FORBIDDEN',
          mismatchedActionDigestRejected: true,
          wrongOperatorRejected: true,
          distinctHumanRoutingVerified: true,
          cardCallbackVerified: true,
          feishuAppliedExactlyOnce: true,
        })

        // Emit structured E04 / DEC-01..03 + E04-feishu sub-criterion evidence aligned with L8 (`actual.subCriteria`) and validate via tools/evidence-index.
        const subCriteria: Record<string, 'PASS' | 'FAIL' | 'NOT_VERIFIED'> = {
          'DEC-01.nestedConductorsGte2': 'PASS',
          'DEC-01.lowLevelInnerConductorHandled': 'PASS',
          'DEC-01.serialEscalationPreservesDecisionId': 'PASS',
          'DEC-02.concurrentRevisionCasSingleWinner': 'PASS',
          'DEC-02.staleActionDigestRefused': 'PASS',
          'DEC-02.revokedApproverNeverRelayed': 'PASS',
          'DEC-03.codexBridgeAppliedOnce': 'PASS',
          'DEC-03.dshBridgeAppliedOnce': 'PASS',
          'DEC-03.claudeBridgeAppliedOnce': 'PASS',
          'E04.twoHumansDomainRoutedFakeChannels': 'PASS',
          'E04.feishuBridgeAppliedOnce': 'PASS',
          'E04.feishuSignatureMismatchRejected': 'PASS',
          'E04.liveChannelBots': 'NOT_VERIFIED',
          'E04.feishuLiveApp': 'NOT_VERIFIED',
        }
        const written = writeProbeEvidence({
          requirement: 'R05',
          testId: 'E04',
          status: 'NOT_VERIFIED',
          mode: 'scripted',
          command: 'corepack pnpm@11.28.5 test:host',
          versions: {
            node: process.version,
            conductable: '0.0.0',
            dsh: '0.4.1-alpha.1',
            providers: 'codex-decision-bridge-v1 + dsh-decision-bridge-v1 + claude-decision-bridge-v1',
          },
          expected: {
            dec01: { nestedConductorLevels: 2, lowLevelHandledByInnerConductor: true, serialEscalationPreservedDecisionId: true },
            dec02: { concurrentRevisionCasSingleWinner: true, staleActionDigestRefused: true, revokedApproverBlockedAndNeverRelayed: true },
            dec03: { codexBridgeAppliedExactlyOnce: true, dshBridgeAppliedExactlyOnce: true, claudeBridgeAppliedExactlyOnce: true },
            e04: { twoDomainHumansOverChannelTransports: true, feishuExactOnceAndSigMismatchRejected: true },
          },
          actual: { subCriteria, dec01, dec02, dec03, e04, e04Feishu },
          sideEffects: { resolveCounts: dec03['exactOnceCounts'] },
          logs: ['[E04] composed real-DSH-host nested conductors + Telegram/Discord/Feishu + Codex, DSH, and Claude decision bridges passed'],
          trace: events as Record<string, unknown>[],
          notes:
            'Composed real-DSH-host E04 + DEC-01..03 + E04-feishu passed with real mounted access/org services, separate messaging/coordination/conductor runtimes, real Codex/DSH/Claude decision bridges, real @conductable/channel-feishu runtime with FakeFeishuApiClient, fake Telegram/Discord transports, and scripted session/apply ports; overall E04/E04-feishu remain NOT_VERIFIED pending live test bots/app and overall DEC-03 stays NOT_VERIFIED until all three providers share computeActionDigest.',
          caseSlug: 'e04-composed-host',
        })
        expect(existsSync(written.manifestPath)).toBe(true)
        expect(written.logPath && existsSync(written.logPath)).toBe(true)
        expect(written.tracePath && existsSync(written.tracePath)).toBe(true)

        const feishuSubCriteria: Record<string, 'PASS' | 'FAIL' | 'NOT_VERIFIED'> = {
          'E04-feishu.exactOnceDelivery': 'PASS',
          'E04-feishu.signatureMismatchRejected': 'PASS',
          'E04-feishu.cardCallbackVerified': 'PASS',
          'E04-feishu.distinctHumanRoutingVerified': 'PASS',
          'E04-feishu.liveFeishuApp': 'NOT_VERIFIED',
        }
        const writtenFeishu = writeProbeEvidence({
          requirement: 'R06',
          testId: 'E04-feishu',
          status: 'NOT_VERIFIED',
          mode: 'scripted',
          command: 'corepack pnpm@11.28.5 test:host',
          versions: {
            node: process.version,
            conductable: '0.0.0',
            dsh: '0.4.1-alpha.1',
            channel: '@conductable/channel-feishu (FakeFeishuApiClient)',
          },
          expected: {
            exactOnceDelivery: true,
            signatureMismatchRejected: true,
            distinctHumanRoutingVerified: true,
            cardCallbackVerified: true,
          },
          actual: { subCriteria: feishuSubCriteria, ...e04Feishu, liveFeishuAppVerified: false },
          sideEffects: { feishuDeliveries: e04Feishu['feishuDeliveries'], resolveCounts: { 'nr-codex-ops': 1 } },
          logs: ['[E04-feishu] bridge-level Feishu exact-once delivery, signature-mismatch rejection, and signed card approval passed'],
          trace: events as Record<string, unknown>[],
          notes:
            'Bridge-level E04-feishu passed on real DSH host using @conductable/channel-feishu and deterministic FakeFeishuApiClient; live Feishu remains NOT_VERIFIED until the owner test app exists.',
          caseSlug: 'e04-feishu-composed-host',
        })
        expect(existsSync(writtenFeishu.manifestPath)).toBe(true)

        const evidenceIndexPath = resolve(ROOT, 'tools/evidence-index/index.mjs')
        const evidenceIndex = (await import(evidenceIndexPath)) as {
          parseAndValidateManifest(
            rawJson: string,
            meta: { readonly testId: string; readonly runId: string; readonly relPath: string },
          ): { readonly violations: readonly string[] }
        }
        for (const [testId, manifestPath] of [
          ['E04', written.manifestPath],
          ['E04-feishu', writtenFeishu.manifestPath],
        ] as const) {
          const runId = basename(dirname(manifestPath))
          const checked = evidenceIndex.parseAndValidateManifest(readFileSync(manifestPath, 'utf8'), {
            testId,
            runId,
            relPath: `artifacts/evidence/${testId}/${runId}/manifest.json`,
          })
          expect(checked.violations).toEqual([])
        }
      } finally {
        await boot.shutdown({ timeoutMs: 10_000 })
      }
    },
    90_000,
  )
})
