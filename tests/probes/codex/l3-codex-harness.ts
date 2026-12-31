/**
 * Local L3 Codex probe harness (directive §9).
 *
 * Kept local under `tests/probes/codex/` until lane L9 publishes `tests/probes/support`.
 * Enforces isolated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`), checks the pinned
 * `codex-cli 0.180.0` binary and login status, writes structured evidence + redacted traces
 * to `artifacts/evidence/PROV-02/<timestamp>/`, and spawns isolated Codex App Server processes.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { relative, resolve } from 'node:path'
import {
  asProviderInstanceId,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
  type CodexTransport,
  type TraceFrame,
} from '../../../packages/provider-codex/src/index.js'
import { projectTraceFrame, type RedactionContext } from '../../integration/codex/trace-redactor.js'

/** Expected dedicated test Codex home path (never `~/.codex`). */
export const DEFAULT_TEST_CODEX_HOME = '/Volumes/xyw/deepseek-harness/test-homes/codex'

/** Exact pinned Codex CLI version required for L3 verification. */
export const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const EVIDENCE_BASE_DIR = resolve(REPO_ROOT, 'artifacts/evidence/PROV-02')

/** Typed error thrown by L3 Codex probes on timeouts or missing invariants. */
export class L3ProbeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'L3ProbeError'
    this.code = code
  }
}

/** Version metadata captured for every L3 evidence manifest. */
export interface L3VersionInfo {
  readonly node: string
  readonly codex: string | null
  readonly conductableCommit: string
}

/** Result of checking whether the isolated L3 Codex test home is authenticated and ready. */
export type L3PreflightResult =
  | {
      readonly ready: true
      readonly testCodexHome: string
      readonly versions: L3VersionInfo
    }
  | {
      readonly ready: false
      readonly status: 'NOT_VERIFIED'
      readonly testCodexHome: string | null
      readonly reason: string
      readonly versions: L3VersionInfo
    }

/** Input payload for writing an L3 evidence manifest and optional redacted trace. */
export interface L3EvidenceInput {
  readonly caseId: string
  readonly status: 'PASS' | 'FAIL' | 'NOT_VERIFIED'
  readonly command: string
  readonly versions: L3VersionInfo
  readonly testCodexHome: string | null
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly notes: string
  readonly rawTraces?: readonly TraceFrame[]
  readonly redactionCtx?: RedactionContext
  readonly baseDir?: string
}

function readGitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function readCodexVersion(): string | null {
  try {
    return execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

/** Resolves an explicit `CONDUCTABLE_TEST_CODEX_HOME`, rejecting unset or `~/.codex`. */
export function resolveDedicatedCodexHome(
  rawEnv: string | undefined = process.env['CONDUCTABLE_TEST_CODEX_HOME'],
): string | null {
  const trimmed = rawEnv?.trim()
  if (!trimmed) return null
  const resolved = resolve(trimmed)
  if (resolved === resolve(homedir(), '.codex')) return null
  return resolved
}

/** Verifies dedicated `CONDUCTABLE_TEST_CODEX_HOME`, pinned Codex CLI version, and login state. */
export function checkL3CodexPreflight(
  rawEnv: string | undefined = process.env['CONDUCTABLE_TEST_CODEX_HOME'],
): L3PreflightResult {
  const versions: L3VersionInfo = {
    node: process.version,
    codex: readCodexVersion(),
    conductableCommit: readGitCommit(),
  }

  const testCodexHome = resolveDedicatedCodexHome(rawEnv)
  if (!testCodexHome) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome: null,
      reason: `CONDUCTABLE_TEST_CODEX_HOME is unset or points to ~/.codex (expected ${DEFAULT_TEST_CODEX_HOME})`,
      versions,
    }
  }

  if (versions.codex !== PINNED_CODEX_VERSION) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Pinned ${PINNED_CODEX_VERSION} required; observed ${versions.codex ?? 'missing'}`,
      versions,
    }
  }

  if (!existsSync(testCodexHome)) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Dedicated test CODEX_HOME does not exist yet: ${testCodexHome}`,
      versions,
    }
  }

  const login = spawnSync('codex', ['login', 'status'], {
    env: { ...process.env, CODEX_HOME: testCodexHome },
    encoding: 'utf8',
  })
  const loginOutput = `${login.stdout ?? ''}${login.stderr ?? ''}`.trim()
  if (login.status !== 0 || !/logged in/i.test(loginOutput)) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Dedicated test CODEX_HOME is not logged in (${testCodexHome}); run CODEX_HOME=${testCodexHome} codex login`,
      versions,
    }
  }

  return { ready: true, testCodexHome, versions }
}

/** Writes `manifest.json` and optional redacted `<caseId>.trace.jsonl` under `artifacts/evidence/PROV-02/<ts>/`. */
export function writeL3Evidence(input: L3EvidenceInput): { readonly dir: string; readonly manifestPath: string } {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const baseDir = input.baseDir ?? EVIDENCE_BASE_DIR
  const dir = resolve(baseDir, `${stamp}-${input.caseId}`)
  mkdirSync(dir, { recursive: true })

  const traceFiles: string[] = []
  if (input.rawTraces && input.rawTraces.length > 0) {
    const tracePath = resolve(dir, `${input.caseId}.trace.jsonl`)
    const redactionCtx: RedactionContext = input.redactionCtx ?? { secrets: [] }
    const projected = input.rawTraces
      .map((frame) => projectTraceFrame(frame, redactionCtx))
      .filter((frame): frame is Record<string, unknown> => frame !== null)
    const lines = [
      JSON.stringify({
        meta: {
          caseId: input.caseId,
          codexVersion: input.versions.codex,
          status: input.status,
          recordedAt: new Date().toISOString(),
        },
      }),
      ...projected.map((frame) => JSON.stringify(frame)),
    ]
    writeFileSync(tracePath, `${lines.join('\n')}\n`, 'utf8')
    traceFiles.push(relative(REPO_ROOT, tracePath))
  }

  const manifestPath = resolve(dir, 'manifest.json')
  const manifest = {
    requirement: 'R01',
    test: 'PROV-02',
    caseId: input.caseId,
    status: input.status,
    mode: 'real-l3',
    conductableCommit: input.versions.conductableCommit,
    versions: input.versions,
    environment: {
      os: process.platform,
      arch: process.arch,
      node: process.version,
      testCodexHome: input.testCodexHome,
    },
    command: input.command,
    expected: input.expected,
    actual: input.actual,
    trace: traceFiles,
    notes: input.notes,
    recordedAt: new Date().toISOString(),
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir, manifestPath }
}

/** Awaits the first `RuntimeEventV1` of `kind` satisfying `predicate` within `timeoutMs`. */
export function waitForEvent<K extends RuntimeEventV1['kind']>(
  provider: CodexRuntimeProvider,
  kind: K,
  predicate: (ev: Extract<RuntimeEventV1, { kind: K }>) => boolean = () => true,
  timeoutMs = 90_000,
): Promise<Extract<RuntimeEventV1, { kind: K }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new L3ProbeError('EVENT_TIMEOUT', `Timed out waiting for event kind=${kind}`))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== kind) return
      const typed = ev as Extract<RuntimeEventV1, { kind: K }>
      if (!predicate(typed)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(typed)
    })
  })
}

/** Creates a `CodexRuntimeProvider` pinned to `testCodexHome` with trace capture and transport access. */
export function createIsolatedCodexProvider(options: {
  readonly instanceId: string
  readonly codexVersion: string
  readonly testCodexHome: string
  readonly workDir: string
  readonly logDir: string
  readonly extraArgs?: readonly string[]
}): {
  readonly provider: CodexRuntimeProvider
  readonly rawTraces: TraceFrame[]
  readonly events: RuntimeEventV1[]
  getActiveTransport(): CodexTransport | null
} {
  mkdirSync(options.logDir, { recursive: true })
  const rawTraces: TraceFrame[] = []
  const events: RuntimeEventV1[] = []
  let activeTransport: CodexTransport | null = null

  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId(options.instanceId),
    runtimeVersion: options.codexVersion,
    defaultCwd: options.workDir,
    createTransport: () => {
      const transport = spawnCodexAppServer({
        cwd: options.workDir,
        args: ['--log-dir', options.logDir, ...(options.extraArgs ?? [])],
        env: { ...process.env, CODEX_HOME: options.testCodexHome },
      })
      activeTransport = transport
      return transport
    },
    onTrace: (frame) => rawTraces.push(frame),
  })
  provider.subscribe((ev) => events.push(ev))

  return {
    provider,
    rawTraces,
    events,
    getActiveTransport: () => activeTransport,
  }
}
