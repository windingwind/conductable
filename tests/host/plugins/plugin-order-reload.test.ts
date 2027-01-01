/**
 * Joint host gate (directive §10): plugin registration order and runtime unload/reload
 * on the unmodified pinned DSH 0.4.1-alpha.1 host using packed `@conductable/*` tarballs.
 *
 * Uses a clearly labelled scripted LLM adapter (`scripted-plugin-gate/scripted-plugin-gate-1`,
 * `mode: 'scripted'`) and runs under `pnpm test:host` (machine-wide host lock).
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  assertHasPlugin,
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { waitForProbeTrace } from '../dsh/probe-plugin.js'
import { startPackedStagingRegistry, type PackedStagingRegistry } from './packed-registry.js'

const PACKED_WORKSPACE_DIRS = [
  'packages/api-v1',
  'packages/session',
  'packages/organization',
  'packages/messaging',
  'packages/agent-tools',
  'packages/provider-dsh',
] as const

const ORDER_FORWARD_BATCHES: readonly (readonly string[])[] = [
  ['@conductable/session', '@conductable/organization', '@conductable/messaging'],
  ['@conductable/agent-tools', '@conductable/provider-dsh'],
]

const ORDER_REVERSE_BATCHES: readonly (readonly string[])[] = [
  ['@conductable/provider-dsh', '@conductable/agent-tools'],
  ['@conductable/messaging', '@conductable/organization', '@conductable/session'],
]

const EXPECTED_PLUGIN_IDS = [
  { id: 'conductable-session', name: '@conductable/session' },
  { id: 'conductable-organization', name: '@conductable/organization' },
  { id: 'conductable-messaging', name: '@conductable/messaging' },
  { id: 'conductable-agent-tools', name: '@conductable/agent-tools' },
  { id: 'conductable-provider-dsh', name: '@conductable/provider-dsh' },
] as const

const PROBE_PLUGIN_PATH = resolve(import.meta.dirname, 'lifecycle-probe-plugin.mjs')

function stripObservedAt(caps: unknown): unknown {
  const obj = caps as Record<string, unknown> | undefined
  return obj ? { providerInstanceId: obj.providerInstanceId, capabilities: obj.capabilities } : obj
}

function writeLifecyclePatch(homeDir: string, options: { disableRootAgentTools?: boolean } = {}): string {
  const filename = options.disableRootAgentTools ? 'lifecycle-reload.patch.yml' : 'lifecycle-probe.patch.yml'
  const patchPath = join(homeDir, filename)
  const lines = [
    '- id: conductable-provider-dsh',
    '  config:',
    '    defaultLlmProvider: scripted-plugin-gate',
    '    defaultLlmModel: scripted-plugin-gate-1',
  ]
  if (options.disableRootAgentTools) {
    lines.push('- id: conductable-agent-tools', '  disabled: true')
  }
  lines.push(
    '- insert:',
    '    - id: conductable-plugin-lifecycle-probe',
    `      name: ${JSON.stringify(PROBE_PLUGIN_PATH)}`,
    '',
  )
  writeFileSync(patchPath, lines.join('\n'), 'utf8')
  return patchPath
}

async function installPackedPluginsInBatches(
  host: IsolatedDshHost,
  registry: PackedStagingRegistry,
  batches: readonly (readonly string[])[],
): Promise<void> {
  for (const batch of batches) {
    const specs = batch.map((pkgName) => {
      const version = registry.versions[pkgName]
      if (!version) throw new Error(`Missing packed version for ${pkgName}`)
      return `${pkgName}@${version}`
    })
    await host.pluginCommand(['add', ...specs], { timeoutMs: 120_000 })
  }
}

describe('joint host gate: plugin registration order and runtime unload/reload (scripted model)', () => {
  let registry: PackedStagingRegistry
  let forwardHost: IsolatedDshHost
  const hosts: IsolatedDshHost[] = []

  beforeAll(async () => {
    registry = await startPackedStagingRegistry(PACKED_WORKSPACE_DIRS)
    forwardHost = await createIsolatedDshHost({
      prefix: 'plugin-order-forward',
      extraEnv: { NPM_CONFIG_USERCONFIG: registry.npmrcPath },
    })
    await installPackedPluginsInBatches(forwardHost, registry, ORDER_FORWARD_BATCHES)
  }, 120_000)

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  afterAll(async () => {
    if (forwardHost) await forwardHost.cleanup()
    await registry.close()
  }, 30_000)

  it('boots all five packed conductable plugins in forward and reverse order with identical resolved services and zero activation errors', async () => {
    expect(getDshVersion()).toBe('0.4.1-alpha.1')

    const bootAndCheckOrder = async (host: IsolatedDshHost, label: string) => {
      const dump = await host.dumpConfig()
      for (const expected of EXPECTED_PLUGIN_IDS) {
        assertHasPlugin(dump, expected)
      }
      const pluginOrder = dump.entries
        .map((e) => e.id)
        .filter((id) => EXPECTED_PLUGIN_IDS.some((p) => p.id === id))

      const patchPath = writeLifecyclePatch(host.homeDir)
      const tracePath = join(host.homeDir, `order-${label}.jsonl`)
      const booted = await host.boot({
        patches: [patchPath],
        timeoutMs: 45_000,
        extraEnv: {
          CONDUCTABLE_PROBE_TRACE: tracePath,
          CONDUCTABLE_LIFECYCLE_PHASE: 'order-check',
        },
      })
      try {
        expect(booted.activation.inactiveEntries).toEqual([])
        expect(booted.activation.startupLogs).toEqual([])
        expect(booted.activation.ok).toBe(true)

        const events = await waitForProbeTrace(tracePath, 25_000)
        expect(events.find((e) => e.event === 'probe/error')).toBeUndefined()
        const summary = events.find((e) => e.event === 'probe/order-summary')
        expect(summary).toBeDefined()
        return { summary, pluginOrder }
      } finally {
        await booted.shutdown()
      }
    }

    const reverseHost = await createIsolatedDshHost({
      prefix: 'plugin-order-reverse',
      extraEnv: { NPM_CONFIG_USERCONFIG: registry.npmrcPath },
    })
    hosts.push(reverseHost)
    await installPackedPluginsInBatches(reverseHost, registry, ORDER_REVERSE_BATCHES)

    const forward = await bootAndCheckOrder(forwardHost, 'forward')
    const reverse = await bootAndCheckOrder(reverseHost, 'reverse')

    expect(forward.pluginOrder).not.toEqual(reverse.pluginOrder)
    expect(forward.pluginOrder.indexOf('conductable-session')).toBeLessThan(
      forward.pluginOrder.indexOf('conductable-provider-dsh'),
    )
    expect(reverse.pluginOrder.indexOf('conductable-provider-dsh')).toBeLessThan(
      reverse.pluginOrder.indexOf('conductable-session'),
    )

    expect(forward.summary?.mode).toBe('scripted')
    expect(reverse.summary?.mode).toBe('scripted')
    expect(forward.summary?.resolvedServices).toEqual([
      'conductableAccessV1',
      'conductableMessagingV1',
      'conductableOrganizationV1',
      'conductableSessionV1',
    ])
    expect(reverse.summary?.resolvedServices).toEqual(forward.summary?.resolvedServices)
    expect(stripObservedAt(reverse.summary?.dshLocalCapabilities)).toEqual(
      stripObservedAt(forward.summary?.dshLocalCapabilities),
    )
    expect(forward.summary?.sendOutcome).toBe('completed')
    expect(reverse.summary?.sendOutcome).toBe('completed')
    expect(Number(forward.summary?.orgParticipantCount)).toBeGreaterThanOrEqual(1)
    expect(Number(reverse.summary?.orgParticipantCount)).toBeGreaterThanOrEqual(1)
  }, 180_000)

  it('unloads and reloads packed provider-dsh and agent-tools plugins at runtime via Cordis fork dispose/re-plugin, releasing subscriptions, bindings and tool-resolver registration and restoring ownership without duplicates', async () => {
    // Reuse the forward-installed isolated DSH_HOME (cleanly shut down after Test 1) in a fresh
    // host boot with its own providerInstanceId (`dsh:reload-gate`) and trace path. Root
    // `conductable-agent-tools` is disabled in this boot so the reloadable Cordis fork owns its
    // live lifecycle (register -> dispose -> re-register) without conflicting with the root row.
    const patchPath = writeLifecyclePatch(forwardHost.homeDir, { disableRootAgentTools: true })
    const tracePath = join(forwardHost.homeDir, 'reload-gate.jsonl')

    const booted = await forwardHost.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_PROBE_TRACE: tracePath,
        CONDUCTABLE_LIFECYCLE_PHASE: 'reload-check',
      },
    })
    try {
      expect(booted.activation.ok).toBe(true)
      expect(booted.activation.inactiveEntries).toEqual([])
      expect(booted.activation.startupLogs).toEqual([])

      const events = await waitForProbeTrace(tracePath, 30_000)
      expect(events.find((e) => e.event === 'probe/error')).toBeUndefined()
      const summary = events.find((e) => e.event === 'probe/reload-summary')
      expect(summary).toBeDefined()

      expect(summary?.mode).toBe('scripted')
      expect(summary?.beforeOwnership).toBe('managed')
      expect(summary?.send1Outcome).toBe('completed')
      expect(summary?.toolBoundBeforeUnload).toBe(true)
      expect(summary?.endpointBoundBeforeUnload).toBe(true)

      // Unload assertions: provider, real agent-tools toolAttachmentResolver, and messaging binding released.
      expect(summary?.providerUnavailableAfterUnload).toBe(true)
      expect(summary?.toolResolverReleasedAfterUnload).toBe(true)
      expect(summary?.endpointReleasedAfterUnload).toBe(true)

      // Reload assertions: ownership restored, bindings rebound, zero duplicate registrations or deliveries.
      expect(summary?.restoredOwnership).toBe('managed')
      expect(summary?.restoredNativeId).toBe(summary?.nativeId)
      expect(summary?.duplicateProviderRejected).toBe(true)
      expect(summary?.toolReboundAfterReload).toBe(true)
      expect(summary?.endpointReboundAfterReload).toBe(true)
      expect(summary?.send2Outcome).toBe('completed')
      expect(Number(summary?.fork1EventCountBeforeUnload)).toBeGreaterThan(0)
      expect(summary?.fork1EventCountAfterReload).toBe(summary?.fork1EventCountAtUnload)
      expect(Number(summary?.fork2EventCountAfterReload)).toBeGreaterThan(0)
      expect(summary?.fork2SettledForSend2).toBe(1)
    } finally {
      await booted.shutdown()
    }
  }, 180_000)
})
