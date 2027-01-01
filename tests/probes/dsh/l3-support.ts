/**
 * Minimal local L3 probe helpers for `tests/probes/dsh/**` (directive §9).
 *
 * Kept intentionally small and self-contained until lane L9's shared `tests/probes/support`
 * evidence writer lands; follows the exact `scripts/lib/evidence.mjs` manifest schema and
 * `tests/integration/support` isolated `DSH_HOME` rules (never modifying `~/.dsh`).
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  createIsolatedDshHost,
  getDshVersion,
  resolveDshCli,
  type IsolatedDshHost,
} from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Allowed evidence status values (AGENTS.md). */
export type EvidenceStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED' | 'NOT_APPLICABLE'

/** One redacted JSONL event emitted by an in-host L3 probe plugin. */
export interface L3TraceEvent {
  /** ISO timestamp when the event was recorded. */
  readonly ts: string
  /** Structured event name. */
  readonly event: string
  /** Event-specific redacted fields. */
  readonly [key: string]: unknown
}

/** Input payload for writing an `artifacts/evidence/PROV-01/<timestamp>/manifest.json` file. */
export interface Prov01EvidenceInput {
  /** Final verdict status; missing credentials must be `'NOT_VERIFIED'`, never `'PASS'`. */
  readonly status: EvidenceStatus
  /** Version metadata (DSH CLI, LLM provider/model, Node). */
  readonly versions: Readonly<Record<string, string>>
  /** Expected observations JSON. */
  readonly expected: unknown
  /** Actual observations JSON. */
  readonly actual: unknown
  /** Relative paths to redacted trace files. */
  readonly trace?: readonly string[]
  /** Human-readable notes. */
  readonly notes: string
  /** Command recorded in the manifest. */
  readonly command?: string
  /** Optional root directory override (used by synthetic tests to avoid polluting real evidence). */
  readonly evidenceRoot?: string
}

function readGitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

/** Writes an evidence manifest to `artifacts/evidence/PROV-01/<timestamp>/manifest.json`. */
export function writeProv01Evidence(input: Prov01EvidenceInput): {
  readonly dir: string
  readonly manifestPath: string
} {
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const relDir = join('artifacts', 'evidence', 'PROV-01', runId)
  const absDir = input.evidenceRoot ? join(input.evidenceRoot, 'PROV-01', runId) : join(REPO_ROOT, relDir)
  mkdirSync(absDir, { recursive: true })
  const manifest = {
    requirement: 'R01',
    test: 'PROV-01',
    status: input.status,
    mode: 'real',
    conductableCommit: readGitHead(),
    versions: input.versions,
    environment: { os: process.platform, arch: process.arch, node: process.version },
    command: input.command ?? 'pnpm exec vitest run --project probes tests/probes/dsh/l3-dsh-real-model.test.ts',
    expected: input.expected,
    actual: input.actual,
    trace: input.trace ?? [],
    sideEffects: null,
    notes: input.notes,
    recordedAt: new Date().toISOString(),
  }
  const manifestPath = join(absDir, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir: relDir, manifestPath }
}

/** Writes redacted JSONL L3 trace events to `artifacts/traces/dsh/<version>/<scenario>.jsonl`. */
export function writeRedactedL3Trace(
  dshVersion: string,
  scenario: string,
  events: readonly L3TraceEvent[],
): string {
  const relPath = join('artifacts', 'traces', 'dsh', dshVersion, `${scenario}.jsonl`)
  const absPath = join(REPO_ROOT, relPath)
  mkdirSync(dirname(absPath), { recursive: true })
  const sanitized = events
    .map((event) =>
      JSON.stringify(event)
        .replace(/([?&]token=)[^&"\\]+/g, '$1[REDACTED]')
        .replace(/\/Volumes\/[^"\\]+/g, '<WORKSPACE>'),
    )
    .join('\n')
  writeFileSync(absPath, `${sanitized}\n`, 'utf8')
  return relPath
}

/** Resolves the pinned DSH CLI path, its isolated version, and optional logged-in credentials file. */
export function resolveDshL3Environment(credentialsOverride?: string): {
  readonly cliPath: string | null
  readonly dshVersion: string | null
  readonly credentialsPath: string | null
} {
  let cliPath: string | null = null
  try {
    cliPath = resolveDshCli()
  } catch {
    cliPath = null
  }
  const dshVersion = cliPath ? getDshVersion(cliPath) : null
  const candidateCreds =
    credentialsOverride ?? process.env['DSH_CREDENTIALS_FILE'] ?? join(homedir(), '.dsh', '.credentials.yaml')
  const credentialsPath = existsSync(candidateCreds) ? candidateCreds : null
  return { cliPath, dshVersion, credentialsPath }
}

/** Creates an isolated `DSH_HOME` under `artifacts/tmp/` with a read-only copy of `.credentials.yaml`. */
export async function createCredentialedIsolatedDshHost(
  credentialsPath: string,
  prefix: string,
): Promise<IsolatedDshHost> {
  const host = await createIsolatedDshHost({ prefix })
  const dest = join(host.homeDir, '.credentials.yaml')
  copyFileSync(credentialsPath, dest)
  chmodSync(dest, 0o600)
  return host
}

/** Writes a temporary ESM DSH plugin bundle inside `parentDir` and returns its directory path. */
export function writeL3ProbePlugin(
  parentDir: string,
  opts: { readonly dirName: string; readonly pkgName: string; readonly id: string; readonly code: string },
): string {
  const dir = join(parentDir, opts.dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: opts.pkgName,
        version: '0.0.0',
        type: 'module',
        main: 'index.js',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    `- insert:\n    - id: ${opts.id}\n      name: ${opts.pkgName}\n`,
  )
  writeFileSync(join(dir, 'index.js'), opts.code, 'utf8')
  return dir
}

/** Polls a JSONL trace file until a terminal event (`probe/done`, `probe/error`, `probe/not-verified`) appears. */
export async function waitForL3Trace(
  tracePath: string,
  timeoutMs = 150_000,
): Promise<L3TraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const lines = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
      const events = lines.map((line) => JSON.parse(line) as L3TraceEvent)
      const terminal = events.find(
        (e) => e.event === 'probe/done' || e.event === 'probe/error' || e.event === 'probe/not-verified',
      )
      if (terminal) return events
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return [
    {
      ts: new Date().toISOString(),
      event: 'probe/error',
      ok: false,
      message: `Timed out after ${timeoutMs}ms waiting for L3 trace in ${tracePath}`,
    },
  ]
}
