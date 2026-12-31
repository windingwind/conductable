/**
 * Shared helpers for installing and awaiting in-host DSH probe plugins during P0 integration tests.
 *
 * Keeps probe plugin scaffolding, JSONL trace reading, and redacted fixture persistence DRY
 * across P0-C, P0-D(remote), and P0-E(dsh) without duplicating boilerplate.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DshHostError } from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** One JSONL trace record emitted by an in-host probe plugin. */
export interface ProbeTraceEvent {
  /** Monotonic ISO timestamp of the observation. */
  ts: string
  /** Structured event name (e.g. `p0-c/create`, `probe/done`, `probe/error`). */
  event: string
  /** Event-specific redacted payload. */
  [key: string]: unknown
}

/** Writes a temporary ESM DSH plugin bundle inside `parentDir` and returns its directory path. */
export function writeProbePlugin(
  parentDir: string,
  opts: { dirName: string; pkgName: string; id: string; code: string },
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
  writeFileSync(join(dir, 'index.js'), opts.code)
  return dir
}

/** Polls a JSONL trace file until `probe/done` or `probe/error` appears, then returns all events. */
export async function waitForProbeTrace(
  tracePath: string,
  timeoutMs = 20_000,
): Promise<ProbeTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const lines = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
      const events = lines.map((line) => JSON.parse(line) as ProbeTraceEvent)
      const terminal = events.find((e) => e.event === 'probe/done' || e.event === 'probe/error')
      if (terminal) return events
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new DshHostError(`Timed out after ${timeoutMs}ms waiting for probe/done in ${tracePath}`)
}

/**
 * Writes redacted JSONL probe events to `artifacts/traces/dsh/<version>/<scenario>.jsonl`.
 *
 * Committed fixture files under `fixtures/traces/dsh/` are NEVER rewritten during ordinary
 * integration runs; set `CONDUCTABLE_UPDATE_TRACES=1` to explicitly promote a trace fixture.
 */
export function writeRedactedTraceFixture(
  dshVersion: string,
  scenario: string,
  events: readonly ProbeTraceEvent[],
): string {
  const baseDir =
    process.env.CONDUCTABLE_UPDATE_TRACES === '1'
      ? join(REPO_ROOT, 'fixtures', 'traces', 'dsh', dshVersion)
      : join(REPO_ROOT, 'artifacts', 'traces', 'dsh', dshVersion)
  const target = join(baseDir, `${scenario}.jsonl`)
  mkdirSync(dirname(target), { recursive: true })
  const sanitized = events
    .map((event) =>
      JSON.stringify(event)
        .replace(/([?&]token=)[^&"\\]+/g, '$1[REDACTED]')
        .replace(/\/Volumes\/[^"\\]+/g, '<WORKSPACE>'),
    )
    .join('\n')
  writeFileSync(target, `${sanitized}\n`, 'utf8')
  return target
}
