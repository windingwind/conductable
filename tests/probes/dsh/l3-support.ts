/**
 * DSH-specific L3 probe environment and host helpers for `tests/probes/dsh/**` (directive §9).
 *
 * Evidence manifests and redacted traces are written exclusively through the shared
 * `tests/probes/support` writer (`writeProbeEvidence` / `writeMissingCredentialsEvidence`).
 * Isolated `DSH_HOME` directories always live under `artifacts/tmp/` and never modify `~/.dsh`.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createIsolatedDshHost,
  getDshVersion,
  resolveDshCli,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../support/index.js'

/** One redacted JSONL event emitted by an in-host L3 probe plugin. */
export interface L3TraceEvent {
  /** ISO timestamp when the event was recorded. */
  readonly ts: string
  /** Structured event name. */
  readonly event: string
  /** Event-specific redacted fields. */
  readonly [key: string]: unknown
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

/** Creates an isolated `DSH_HOME` under `artifacts/tmp/` with a mode-0600 copy of `.credentials.yaml`. */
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

/** Input for checking either boot's trace for `probe/not-verified` and writing `NOT_VERIFIED` evidence. */
export interface RecordBootNotVerifiedInput {
  /** Events collected from the boot under inspection (e.g. `boot1Events` or `boot2Events`). */
  readonly bootEvents: readonly L3TraceEvent[]
  /** Full trace to persist in `trace.jsonl` (may include both boots when Boot 2 failed). */
  readonly trace: readonly L3TraceEvent[]
  /** Boot label for notes and case slug (e.g. `'boot1'` or `'boot2'`). */
  readonly phase: 'boot1' | 'boot2'
  /** Observed DSH version string. */
  readonly dshVersion: string
  /** Expected pinned DSH version string. */
  readonly expectedDshVersion: string
  /** LLM provider name. */
  readonly llmProvider: string
  /** Reproducible CLI command recorded in the manifest. */
  readonly command: string
  /** Optional evidence root override for deterministic tests. */
  readonly rootDir?: string
}

/**
 * Checks `bootEvents` for `probe/not-verified`; if present, writes a `NOT_VERIFIED` evidence
 * manifest (`credentialsPresent: false`) via `tests/probes/support` and returns its path and reason.
 */
export function recordBootNotVerifiedIfPresent(
  input: RecordBootNotVerifiedInput,
): { readonly manifestPath: string; readonly reason: string } | null {
  const notVerified = input.bootEvents.find((e) => e.event === 'probe/not-verified')
  if (!notVerified) return null
  const reason = String(notVerified['reason'] ?? 'account unavailable')
  const { manifestPath } = writeProbeEvidence({
    requirement: 'R01',
    testId: 'PROV-01',
    status: 'NOT_VERIFIED',
    mode: 'real',
    command: input.command,
    credentialsPresent: false,
    versions: { dsh: input.dshVersion, llmProvider: input.llmProvider, node: process.version },
    expected: { dshVersion: input.expectedDshVersion, llmProvider: input.llmProvider },
    actual: { phase: input.phase, reason },
    trace: input.trace,
    caseSlug: `dsh-l3-${input.phase}-account-unavailable`,
    notes: `Logged-in DeepSeek account or model unavailable during ${input.phase}; recorded NOT_VERIFIED.`,
    ...(input.rootDir ? { rootDir: input.rootDir } : {}),
  })
  return { manifestPath, reason }
}
