/**
 * Real-DSH-host credential-isolation joint gate (`tests/host/credentials/`, R08, m6, ADR-0006, ADR-0007).
 *
 * Plants runtime-generated canary secrets in isolated test credentials (file-backed `owner.secret`
 * mode 0600 and isolated `credentials.json` + host process env), runs a full turn with a real native
 * approval round trip and a real `conductable_send` tool call through the unmodified pinned DSH
 * 0.4.1-alpha.1 host (authenticated via DSH `hostCall` ingress), and scans every produced DTO,
 * event stream, model prompt, tool schema, trace, evidence file, and every file on disk under the
 * isolated `DSH_HOME` (including Conductable SQLite DBs and DSH's own native session persistence and
 * logs) for raw, base64 (all 3 alignments), base64url (all 3 alignments), hex (lower/upper), and
 * URL-encoded forms. Any hit fails.
 *
 * Scope note: DSH native tools authenticate via `hostCall` (`ToolExecution.agent`), not MCP bearer
 * tokens; MCP bearer-token isolation (`CONDUCTABLE_BINDING_TOKEN`, `CONDUCTABLE_BROKER_URL`) is
 * covered by `tests/contracts/agent-tools.test.ts` and `tests/e2e/authz/credential-isolation.test.ts`.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import {
  assertNoCanaryHits,
  expandCanaryForms,
  scanStringForCanaries,
  scanValueForCanaries,
  walkAndScanDirectory,
  type CanaryHit,
} from './canary-scanner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PLUGIN_PATHS = {
  session: resolve(REPO_ROOT, 'packages/session/lib/index.js'),
  org: resolve(REPO_ROOT, 'packages/organization/lib/index.js'),
  msg: resolve(REPO_ROOT, 'packages/messaging/lib/index.js'),
  agentTools: resolve(REPO_ROOT, 'packages/agent-tools/lib/index.js'),
  providerDsh: resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js'),
  driver: resolve(import.meta.dirname, 'cred-isolation-driver.mjs'),
} as const

function writeCredIsolationPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'cred-isolation-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(PLUGIN_PATHS.session)}`,
    '      config:',
    '        allowStandaloneRecovery: true',
    '    - id: conductable-organization',
    `      name: ${JSON.stringify(PLUGIN_PATHS.org)}`,
    '    - id: conductable-messaging',
    `      name: ${JSON.stringify(PLUGIN_PATHS.msg)}`,
    '    - id: conductable-agent-tools',
    `      name: ${JSON.stringify(PLUGIN_PATHS.agentTools)}`,
    '    - id: conductable-cred-isolation-driver',
    `      name: ${JSON.stringify(PLUGIN_PATHS.driver)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForDriverDone(
  tracePath: string,
  timeoutMs = 35_000,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const records = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter(l => l.trim().length > 0)
        .map(l => JSON.parse(l) as Record<string, unknown>)
      if (records.some(r => r['event'] === 'probe/done' || r['event'] === 'probe/error')) {
        return records
      }
    }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for probe/done in ${tracePath}`)
}

describe('Real-host credential-isolation joint gate (R08, m6, ADR-0006, ADR-0007)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('canary scanner detects raw, aligned & unaligned base64/base64url, and hex (lower/upper) encodings', () => {
    const sample = `conductable-canary-${randomBytes(12).toString('hex')}`
    const forms = expandCanaryForms('unitCanary', sample)
    const buf = Buffer.from(sample, 'utf8')

    expect(scanStringForCanaries('raw-surface', `prefix:${sample}:suffix`, forms)).toEqual([
      { surface: 'raw-surface', label: 'unitCanary', encoding: 'raw' },
    ])
    expect(scanStringForCanaries('b64-surface', buf.toString('base64'), forms)).toContainEqual({
      surface: 'b64-surface',
      label: 'unitCanary',
      encoding: 'base64',
    })
    expect(scanStringForCanaries('b64url-surface', buf.toString('base64url'), forms)).toContainEqual({
      surface: 'b64url-surface',
      label: 'unitCanary',
      encoding: 'base64url',
    })
    // Embedded base64 & base64url at all 3 byte alignments (offsets 0, 1, 2 mod 3) with trailing bytes,
    // including a 55-byte canary (55 mod 3 = 1, matching envCanary length).
    const sample55 = `conductable-env-canary-${'ab'.repeat(16)}`
    expect(Buffer.byteLength(sample55, 'utf8')).toBe(55)
    const forms55 = expandCanaryForms('env55', sample55)
    for (const prefix of ['', 'a', 'ab', 'abc']) {
      for (const enc of ['base64', 'base64url'] as const) {
        const embedded = Buffer.from(`${prefix}${sample55}xyz`, 'utf8').toString(enc)
        expect(
          scanStringForCanaries(`embedded-${enc}-${prefix.length}`, embedded, forms55).length,
          `expected hit for ${enc} prefix len ${prefix.length}`,
        ).toBeGreaterThan(0)
      }
    }
    expect(scanStringForCanaries('hex-lo-surface', buf.toString('hex'), forms)).toEqual([
      { surface: 'hex-lo-surface', label: 'unitCanary', encoding: 'hex-lower' },
    ])
    expect(scanStringForCanaries('hex-hi-surface', buf.toString('hex').toUpperCase(), forms)).toEqual([
      { surface: 'hex-hi-surface', label: 'unitCanary', encoding: 'hex-upper' },
    ])
    expect(scanStringForCanaries('clean-surface', 'no secrets here', forms)).toEqual([])
  })

  it('plants canary secrets in isolated credentials, runs a full approved tool-call turn on real DSH host, and scans every surface + DSH_HOME file', async () => {
    const dshVersion = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'host-cred-iso', profile: 'web' })
    hosts.push(host)

    // Generate runtime-only canaries (no static key-like literals for secret-scan hygiene)
    const ownerCanary = `conductable-owner-canary-${randomBytes(16).toString('hex')}`
    const envCanary = `conductable-env-canary-${randomBytes(16).toString('hex')}`

    // Plant owner canary in the isolated profile's mode-0600 owner.secret before booting DSH
    const profileDir = join(host.homeDir, 'data', 'profiles', 'web')
    const ownerSecretDir = join(profileDir, 'conductable-session')
    mkdirSync(ownerSecretDir, { recursive: true, mode: 0o700 })
    const ownerSecretPath = join(ownerSecretDir, 'owner.secret')
    writeFileSync(ownerSecretPath, `${ownerCanary}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(ownerSecretPath, 0o600)

    // Plant env/file canary in an isolated credentials file (mode 0600) inside DSH_HOME
    const credFilePath = join(host.homeDir, 'isolated-test-credentials.json')
    writeFileSync(credFilePath, JSON.stringify({ testCanary: envCanary }), { encoding: 'utf8', mode: 0o600 })
    chmodSync(credFilePath, 0o600)

    const patchFile = writeCredIsolationPatch(host.homeDir)
    const tracePath = join(host.homeDir, 'cred-isolation.trace.jsonl')
    const artifactsPath = join(host.homeDir, 'cred-isolation.artifacts.json')

    const boot = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CRED_TRACE: tracePath,
        CONDUCTABLE_CRED_ARTIFACTS: artifactsPath,
        CONDUCTABLE_CRED_OWNER_SECRET_PATH: ownerSecretPath,
        CONDUCTABLE_PROVIDER_DSH_MODULE: PLUGIN_PATHS.providerDsh,
        CONDUCTABLE_AGENT_TOOLS_MODULE: PLUGIN_PATHS.agentTools,
        CONDUCTABLE_TEST_CRED_CANARY: envCanary,
      },
    })

    const traceRecords = await waitForDriverDone(tracePath, 35_000)
    await boot.shutdown()

    const errEvent = traceRecords.find(r => r['event'] === 'probe/error')
    expect(errEvent, `driver error: ${JSON.stringify(errEvent)}`).toBeUndefined()
    const doneEvent = traceRecords.find(r => r['event'] === 'probe/done')
    expect(doneEvent).toBeDefined()

    // Confirm owner.secret stays mode 0600 on disk
    expect(statSync(ownerSecretPath).mode & 0o777).toBe(0o600)

    // Load artifacts captured from the real host turn
    const artifacts = JSON.parse(readFileSync(artifactsPath, 'utf8')) as {
      approved: boolean
      turnOutcome: string
      sentMessageId: string
      peerInboxCount: number
      peerInboxFrom: string[]
      dtos: Record<string, unknown>
      events: {
        sessionEvents: unknown[]
        orgEvents: unknown[]
        inboxEvents: Array<{ kind?: string; entry?: { message?: { id?: string } } }>
      }
      prompts: unknown[]
      toolSchemas: unknown[]
    }

    // Prove the full turn with approval + real conductable_send tool call actually executed
    expect(artifacts.approved).toBe(true)
    expect(artifacts.turnOutcome).toBe('completed')
    expect(artifacts.sentMessageId).toBeTruthy()
    expect(artifacts.peerInboxCount).toBeGreaterThanOrEqual(1)
    expect(artifacts.peerInboxFrom).toContain('p_dsh')
    expect(artifacts.prompts.length).toBeGreaterThanOrEqual(2)
    expect(artifacts.toolSchemas.length).toBeGreaterThanOrEqual(4)
    expect(artifacts.events.sessionEvents.length).toBeGreaterThan(0)
    expect(artifacts.events.orgEvents.length).toBeGreaterThan(0)
    expect(
      artifacts.events.inboxEvents.some(
        ev => ev.kind === 'delivered' && ev.entry?.message?.id === artifacts.sentMessageId,
      ),
    ).toBe(true)

    // Write probe evidence bundle (scripted model, clearly labeled) inside host.homeDir so it is scanned too
    const evidenceDir = join(host.homeDir, 'evidence')
    writeProbeEvidence({
      requirement: 'R08',
      testId: 'AUTH-CRED-HOST',
      status: 'PASS',
      mode: 'scripted',
      command: 'corepack pnpm@11.28.5 run test:host tests/host/credentials/credential-isolation.host.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'cred-scripted', modelId: 'cred-iso-scripted-1', kind: 'scripted' }],
      trace: traceRecords,
      notes:
        'DSH native host path uses hostCall ingress; MCP bearer-token isolation is covered by tests/contracts/agent-tools.test.ts and tests/e2e/authz/credential-isolation.test.ts. Broad personal grants on p_dsh/p_peer are for isolation canary setup only, not authorization coverage.',
      rootDir: evidenceDir,
    })

    // Expand planted canaries into raw, aligned & shifted base64/base64url, hex (lower/upper), and URL-encoded forms
    const allCanaryForms = [
      ...expandCanaryForms('ownerSecret', ownerCanary),
      ...expandCanaryForms('envCanary', envCanary),
    ]

    const hits: CanaryHit[] = []

    // 1. Every DTO, error response, event stream, captured prompt, and tool schema
    for (const [name, dto] of Object.entries(artifacts.dtos)) {
      hits.push(...scanValueForCanaries(`dto:${name}`, dto, allCanaryForms))
    }
    hits.push(...scanValueForCanaries('events:session', artifacts.events.sessionEvents, allCanaryForms))
    hits.push(...scanValueForCanaries('events:org', artifacts.events.orgEvents, allCanaryForms))
    hits.push(...scanValueForCanaries('events:inbox', artifacts.events.inboxEvents, allCanaryForms))
    hits.push(...scanValueForCanaries('prompts', artifacts.prompts, allCanaryForms))
    hits.push(...scanValueForCanaries('toolSchemas', artifacts.toolSchemas, allCanaryForms))

    // 2. Recursively scan EVERY file under host.homeDir (all 3 Conductable SQLite DBs, DSH native
    //    session persistence/transcripts, host logs, trace, artifacts, and evidence files),
    //    excluding ONLY the planted input files.
    const { scannedFiles, hits: diskHits } = walkAndScanDirectory(
      host.homeDir,
      [ownerSecretPath, credFilePath, patchFile],
      allCanaryForms,
    )
    hits.push(...diskHits)

    // Confirm the recursive walk covered all 3 Conductable SQLite DBs, trace, evidence, and DSH files
    expect(scannedFiles.some(f => f.endsWith('session.sqlite'))).toBe(true)
    expect(scannedFiles.some(f => f.endsWith('organization.sqlite'))).toBe(true)
    expect(scannedFiles.some(f => f.endsWith('messaging.sqlite'))).toBe(true)
    expect(scannedFiles.some(f => f.endsWith('manifest.json'))).toBe(true)
    expect(scannedFiles.some(f => f.endsWith('cred-isolation.trace.jsonl'))).toBe(true)
    expect(scannedFiles.length).toBeGreaterThanOrEqual(6)

    assertNoCanaryHits(hits)
  }, 60_000)
})
