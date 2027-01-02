/**
 * D326 P0 "bundle-as-shipped" acceptance scenario driver (CLEAN-01 precursor).
 *
 * Installs the PACKED `@conductable/bundle` (and all 14 `@conductable/*` workspace package
 * tarballs) into a disposable isolated `DSH_HOME` under `artifacts/tmp/` with ONLY
 * serializable YAML user config — zero injected JS callbacks and zero test plugin shims.
 *
 * Checks all 7 product assertions independently and reports per-assertion which P0 fix is
 * missing when an assertion fails. Designed at the scenario level so CLEAN-01 can extend it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { startPackedStagingRegistry, type PackedStagingRegistry } from '../plugins/packed-registry.js'

/** All 15 workspace packages needed to install `@conductable/bundle` from packed tarballs only. */
export const BUNDLE_PACKED_WORKSPACE_DIRS = [
  'packages/api-v1',
  'packages/session',
  'packages/provider-dsh',
  'packages/provider-codex',
  'packages/provider-claude',
  'packages/organization',
  'packages/messaging',
  'packages/coordination',
  'packages/agent-tools',
  'packages/conductor',
  'packages/channel-telegram',
  'packages/channel-discord',
  'packages/channel-feishu',
  'packages/ui',
  'packages/bundle',
] as const

export const REQUIRED_ASSERTION_IDS = [
  'session-tools-present',
  'agent-message-delivery',
  'task-report-delivered',
  'request-decision-works',
  'conductor-wake',
  'channel-inbound',
  'ui-reachable',
] as const

export const CHANNEL_INBOUND_TAG = 'p0-edge-inbound-tag-1'
export const CHANNEL_INBOUND_CHAT_ID = 424242

export type BundleAssertionId = (typeof REQUIRED_ASSERTION_IDS)[number]

export interface BundleAssertionResult {
  readonly id: BundleAssertionId
  readonly name: string
  readonly passed: boolean
  readonly missingP0Fix: string | null
  readonly observed: Record<string, unknown>
}

export interface BundleAsShippedReport {
  readonly dshVersion: string
  readonly dshHome: string
  readonly bundleVersion: string
  readonly serializableUserConfigYaml: string
  readonly mountedServices: readonly string[]
  readonly ownerAuthenticated: boolean
  readonly assertions: readonly BundleAssertionResult[]
  readonly passedCount: number
  readonly failedCount: number
  readonly allPassed: boolean
}

export interface EdgeReplyRecord {
  readonly url: string
  readonly chatId: string | number | null
  readonly text: string
}

const OBSERVER_PLUGIN_PATH = resolve(import.meta.dirname, 'bundle-as-shipped-observer.mjs')

interface EdgeFakeTelegramServer {
  readonly baseUrl: string
  readonly getUpdatesPollCount: () => number
  readonly requests: readonly string[]
  readonly replies: readonly EdgeReplyRecord[]
  readonly hasReplyForTestChat: () => boolean
  close(): Promise<void>
}

/** Bounded condition wait helper (replaces fixed sleeps). */
async function waitUntil<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs: number,
  pollMs = 50,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, pollMs))
  }
  return null
}

function readRequestBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolveBody(''))
  })
}

/**
 * Starts a loopback-only fake Telegram Bot API HTTP server at the network edge.
 * No JS callbacks are injected into `@conductable/channel-telegram`; only the serializable
 * `apiBaseUrl` points here so the test can observe whether the shipped plugin actually polls
 * inbound updates AND produces an observable outcome tied to update 1.
 */
async function startEdgeFakeTelegramServer(): Promise<EdgeFakeTelegramServer> {
  const requests: string[] = []
  const replies: EdgeReplyRecord[] = []
  let pollCount = 0
  let deliveredOnce = false

  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/'
    requests.push(url)
    void readRequestBody(req).then((body) => {
      if (/\/sendMessage\b/.test(url)) {
        let chatId: string | number | null = null
        let text = ''
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>
          if (typeof parsed['chat_id'] === 'number' || typeof parsed['chat_id'] === 'string') {
            chatId = parsed['chat_id']
          }
          if (typeof parsed['text'] === 'string') text = parsed['text']
        } catch {
          // Fallback for URL-encoded query/body parameters.
          const params = new URLSearchParams(body || url.split('?')[1] || '')
          chatId = params.get('chat_id')
          text = params.get('text') ?? ''
        }
        replies.push({ url, chatId, text })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result: { message_id: 202 } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (/\/getMe\b/.test(url)) {
        res.end(JSON.stringify({ ok: true, result: { id: 900001, is_bot: true, username: 'p0_edge_bot' } }))
        return
      }
      if (/\/getUpdates\b/.test(url)) {
        pollCount += 1
        const updates = deliveredOnce
          ? []
          : [
              {
                update_id: 1,
                message: {
                  message_id: 101,
                  from: { id: CHANNEL_INBOUND_CHAT_ID, is_bot: false, first_name: 'Alice' },
                  chat: { id: CHANNEL_INBOUND_CHAT_ID, type: 'private' },
                  date: Math.floor(Date.now() / 1000),
                  text: CHANNEL_INBOUND_TAG,
                },
              },
            ]
        deliveredOnce = true
        res.end(JSON.stringify({ ok: true, result: updates }))
        return
      }
      res.end(JSON.stringify({ ok: true, result: {} }))
    })
  })

  await new Promise<void>((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getUpdatesPollCount: () => pollCount,
    requests,
    replies,
    hasReplyForTestChat: () =>
      replies.some((r) => String(r.chatId) === String(CHANNEL_INBOUND_CHAT_ID) && r.text.trim().length > 0),
    async close() {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    },
  }
}

/**
 * Evaluates the `channel-inbound` assertion from observed network-edge and host evidence.
 * Requires BOTH polling AND an observable outcome tied to update 1 (either tagged message
 * delivery inside Conductable OR an unbound-user refusal reply sent to chat 424242).
 * A polling-only adapter that discards update 1 MUST fail.
 */
export function evaluateChannelInboundAssertion(input: {
  readonly getUpdatesPollCount: number
  readonly edgeRequests: readonly string[]
  readonly edgeReplies: readonly EdgeReplyRecord[]
  readonly channelTaggedMessageDelivered: boolean
}): BundleAssertionResult {
  const polled = input.getUpdatesPollCount > 0
  const unboundRefusalObserved = input.edgeReplies.some(
    (r) =>
      String(r.chatId) === String(CHANNEL_INBOUND_CHAT_ID) &&
      r.text.trim().length > 0 &&
      /unbound|not linked|unauthorized|forbidden|pair|bind|denied|refus/i.test(r.text),
  )
  const outcomeTiedToUpdate1 = input.channelTaggedMessageDelivered || unboundRefusalObserved
  const passed = polled && outcomeTiedToUpdate1
  return {
    id: 'channel-inbound',
    name: 'channel inbound (network edge only)',
    passed,
    missingP0Fix: passed
      ? null
      : polled
        ? 'PI-01 (L7 channels): channel-telegram polled getUpdates but produced no observable outcome tied to update 1 (neither tagged message delivery nor unbound-user refusal)'
        : 'PI-01 (L7 channels): channel-telegram has no native inbound long-poll loop started from apply() (handleInboundUpdate is never called from apply())',
    observed: {
      getUpdatesPollCount: input.getUpdatesPollCount,
      edgeRequests: input.edgeRequests.slice(0, 10),
      edgeReplyCount: input.edgeReplies.length,
      channelTaggedMessageDelivered: input.channelTaggedMessageDelivered,
      unboundRefusalObserved,
    },
  }
}

/**
 * Builds purely serializable user YAML config for the isolated profile overlay:
 * enables `conductable-channel-telegram` pointing at the loopback network-edge fake API,
 * plus mounts the read-only scenario observer. Zero JS callbacks or test shims are injected
 * into any `@conductable/*` plugin.
 */
export function buildSerializableUserPatchYaml(options: {
  readonly fakeTelegramBaseUrl: string
  readonly observerPluginPath?: string
}): string {
  const observerPath = options.observerPluginPath ?? OBSERVER_PLUGIN_PATH
  return [
    '# Purely serializable user config for D326 bundle-as-shipped P0 test (zero injected JS).',
    '- id: conductable-channel-telegram',
    '  disabled: false',
    '  config:',
    `    apiBaseUrl: ${JSON.stringify(options.fakeTelegramBaseUrl)}`,
    '    botToken: "p0-edge-fake-token"',
    '- insert:',
    '    - id: conductable-bundle-as-shipped-observer',
    `      name: ${JSON.stringify(observerPath)}`,
    '',
  ].join('\n')
}

async function waitForReportFile(
  reportPath: string,
  timeoutMs: number,
  getDiagnostics?: () => string,
): Promise<Record<string, unknown>> {
  const found = await waitUntil(() => {
    if (!existsSync(reportPath)) return null
    const raw = readFileSync(reportPath, 'utf8').trim()
    if (raw.length === 0) return null
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      return null
    }
  }, timeoutMs, 100)
  if (found) return found
  const diag = getDiagnostics ? `\n--- DSH diagnostics ---\n${getDiagnostics()}` : ''
  throw new Error(`Timed out after ${timeoutMs}ms waiting for bundle-as-shipped observer report at ${reportPath}${diag}`)
}

export interface BundleAsShippedScenarioOptions {
  /** Explicit `dsh` CLI path (e.g. packaged DMG CLI); overrides `DSH_CLI`. */
  readonly cliPath?: string
  /** Explicit `.app` bundle path when `cliPath` and `DSH_CLI` are unset. */
  readonly appPath?: string
  /** Prefix for the disposable `DSH_HOME` under `artifacts/tmp/`. Defaults to `'p0-bundle-as-shipped'`. */
  readonly prefix?: string
  /** Additional purely serializable YAML patch appended after the default user patch. */
  readonly extraSerializablePatchYaml?: string
  /** Retain isolated `DSH_HOME` after run for inspection. */
  readonly keep?: boolean
}

/**
 * Executes the full D326 P0 bundle-as-shipped scenario on an isolated DSH_HOME under `artifacts/tmp/`.
 */
export async function runBundleAsShippedScenario(
  options: BundleAsShippedScenarioOptions = {},
): Promise<BundleAsShippedReport> {
  const edgeTelegram = await startEdgeFakeTelegramServer()
  let registry: PackedStagingRegistry | null = null
  let host: IsolatedDshHost | null = null

  try {
    registry = await startPackedStagingRegistry(BUNDLE_PACKED_WORKSPACE_DIRS)
    const bundleVersion = registry.versions['@conductable/bundle']
    if (!bundleVersion) {
      throw new Error('Failed to pack @conductable/bundle tarball')
    }

    host = await createIsolatedDshHost({
      prefix: options.prefix ?? 'p0-bundle-as-shipped',
      extraEnv: { NPM_CONFIG_USERCONFIG: registry.npmrcPath },
      ...(options.cliPath !== undefined ? { cliPath: options.cliPath } : {}),
      ...(options.appPath !== undefined ? { appPath: options.appPath } : {}),
      ...(options.keep !== undefined ? { keep: options.keep } : {}),
    })
    // Resolve version from the exact same binary selected for boot (honoring cliPath/appPath).
    const dshVersion = getDshVersion(host.cliPath)

    // Install strictly from the packed tarball staging registry (zero workspace links).
    await host.pluginCommand(['add', `@conductable/bundle@${bundleVersion}`], { timeoutMs: 180_000 })

    const reportPath = join(host.homeDir, 'bundle-as-shipped-report.json')
    const patchPath = join(host.homeDir, 'bundle-as-shipped.patch.yml')
    const baseYaml = buildSerializableUserPatchYaml({
      fakeTelegramBaseUrl: edgeTelegram.baseUrl,
    })
    const serializableUserConfigYaml = options.extraSerializablePatchYaml
      ? `${baseYaml}${options.extraSerializablePatchYaml}\n`
      : baseYaml
    writeFileSync(patchPath, serializableUserConfigYaml, 'utf8')

    const booted = await host.boot({
      patches: [patchPath],
      extraEnv: { CONDUCTABLE_BUNDLE_REPORT_PATH: reportPath },
      timeoutMs: 45_000,
    })

    let observerData: Record<string, unknown>
    try {
      observerData = await waitForReportFile(reportPath, 30_000, () => {
        const logs = host?.collectStartupLogs() ?? []
        const startup = logs.map((l) => `[${l.path}]\n${l.content.slice(-2000)}`).join('\n\n')
        return `stdout:\n${booted.stdout().slice(-1500)}\n\nstderr:\n${booted.stderr().slice(-1500)}\n\n${startup}`
      })
      // Bounded condition wait for any background channel long-poll outcome tied to update 1.
      if (observerData['channelTaggedMessageDelivered'] !== true) {
        await waitUntil(() => edgeTelegram.hasReplyForTestChat(), 1_000, 50)
      }
    } finally {
      await booted.shutdown()
    }

    const observerAssertions = Array.isArray(observerData['assertions'])
      ? (observerData['assertions'] as BundleAssertionResult[])
      : []

    const channelAssertion = evaluateChannelInboundAssertion({
      getUpdatesPollCount: edgeTelegram.getUpdatesPollCount(),
      edgeRequests: edgeTelegram.requests,
      edgeReplies: edgeTelegram.replies,
      channelTaggedMessageDelivered: observerData['channelTaggedMessageDelivered'] === true,
    })

    const byId = new Map<string, BundleAssertionResult>(observerAssertions.map((a) => [a.id, a]))
    byId.set('channel-inbound', channelAssertion)

    const assertions: BundleAssertionResult[] = REQUIRED_ASSERTION_IDS.map((id) => {
      const found = byId.get(id)
      if (found) return found
      return {
        id,
        name: id,
        passed: false,
        missingP0Fix: `PI-01: assertion "${id}" did not produce a result (fatalError=${String(observerData['fatalError'] ?? 'none')})`,
        observed: { fatalError: observerData['fatalError'] ?? null },
      }
    })

    const passedCount = assertions.filter((a) => a.passed).length
    const failedCount = assertions.length - passedCount

    return {
      dshVersion,
      dshHome: host.homeDir,
      bundleVersion,
      serializableUserConfigYaml,
      mountedServices: Array.isArray(observerData['mountedServices'])
        ? (observerData['mountedServices'] as string[])
        : [],
      ownerAuthenticated: observerData['ownerAuthenticated'] === true,
      assertions,
      passedCount,
      failedCount,
      allPassed: failedCount === 0,
    }
  } finally {
    if (host) await host.cleanup()
    if (registry) await registry.close()
    await edgeTelegram.close()
  }
}

/** Formats a concise per-assertion PASS/FAIL table naming each missing P0 fix. */
export function formatBundleAsShippedReport(report: BundleAsShippedReport): string {
  const lines = [
    `D326 P0 Bundle-as-Shipped Acceptance Report (DSH ${report.dshVersion}, @conductable/bundle@${report.bundleVersion})`,
    `Result: ${report.passedCount}/${report.assertions.length} PASS, ${report.failedCount} FAIL`,
    '',
    '| Assertion | Status | Observed | Missing P0 Fix |',
    '| --- | --- | --- | --- |',
  ]
  for (const a of report.assertions) {
    const obs = JSON.stringify(a.observed)
    lines.push(
      `| ${a.name} (\`${a.id}\`) | ${a.passed ? 'PASS' : 'FAIL (RED)'} | \`${obs}\` | ${a.missingP0Fix ?? '—'} |`,
    )
  }
  return lines.join('\n')
}
