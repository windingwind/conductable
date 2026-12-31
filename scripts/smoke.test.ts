/**
 * Tests for the smoke dispatcher: a smoke PASS is release evidence, so the dispatcher must never
 * record PASS for a missing, malformed, mislabelled or throwing driver.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SMOKE = resolve('scripts/smoke.mjs')
const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Runs `smoke.mjs codex` in a scratch cwd holding `driverSource` (or no driver) and reads the manifest. */
function runCodexSmoke(driverSource?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'smoke-'))
  created.push(cwd)
  if (driverSource !== undefined) {
    mkdirSync(join(cwd, 'tests/smoke'), { recursive: true })
    writeFileSync(join(cwd, 'tests/smoke/codex.mjs'), driverSource)
  }
  const { status: exitCode } = spawnSync(process.execPath, [SMOKE, 'codex'], { cwd, encoding: 'utf8' })
  const runs = join(cwd, 'artifacts/evidence/PROV-02')
  const [run] = readdirSync(runs)
  const manifest = JSON.parse(readFileSync(join(runs, String(run), 'manifest.json'), 'utf8'))
  return { exitCode, manifest }
}

const IDS = "export const requirement = 'R01'; export const test = 'PROV-02';"

describe('smoke dispatcher', () => {
  it('records NOT_VERIFIED and exits 3 when the target has no driver', () => {
    const { exitCode, manifest } = runCodexSmoke()
    expect(exitCode).toBe(3)
    expect(manifest).toMatchObject({ status: 'NOT_VERIFIED', mode: 'real', test: 'PROV-02' })
  })

  it('records a driver PASS with its observations and exits 0', () => {
    const { exitCode, manifest } = runCodexSmoke(
      `${IDS} export async function run() { return { status: 'PASS', expected: 'reply', actual: 'reply', versions: { codex: '0.180.0' } } }`,
    )
    expect(exitCode).toBe(0)
    expect(manifest).toMatchObject({ status: 'PASS', actual: 'reply', versions: { codex: '0.180.0' } })
  })

  it('turns a PASS without observations into FAIL', () => {
    const { exitCode, manifest } = runCodexSmoke(`${IDS} export async function run() { return { status: 'PASS' } }`)
    expect(exitCode).toBe(1)
    expect(manifest.status).toBe('FAIL')
  })

  it('turns a driver exception into FAIL, recording only class and message', () => {
    const { exitCode, manifest } = runCodexSmoke(
      `${IDS} export async function run() { const e = new TypeError('host missing'); e.stack = 'secret-stack'; throw e }`,
    )
    expect(exitCode).toBe(1)
    expect(manifest).toMatchObject({ status: 'FAIL', actual: 'TypeError: host missing' })
    expect(JSON.stringify(manifest)).not.toContain('secret-stack')
  })

  it('keeps the declared target identity even if the result carries its own', () => {
    const { exitCode, manifest } = runCodexSmoke(
      `${IDS} export async function run() { return { status: 'PASS', expected: 1, actual: 1, test: 'PROV-03', mode: 'fake' } }`,
    )
    expect(exitCode).toBe(0)
    expect(manifest).toMatchObject({ test: 'PROV-02', requirement: 'R01', mode: 'real' })
  })

  it.each(['() => 1', 'NaN', '{ x: undefined }'])('turns a PASS whose observation %s is not JSON into FAIL', actual => {
    const { exitCode, manifest } = runCodexSmoke(
      `${IDS} export async function run() { return { status: 'PASS', expected: 'x', actual: ${actual} } }`,
    )
    expect(exitCode).toBe(1)
    expect(manifest.status).toBe('FAIL')
  })

  it('records FAIL when a driver throws a non-Error value', () => {
    const { exitCode, manifest } = runCodexSmoke(`${IDS} export async function run() { throw null }`)
    expect(exitCode).toBe(1)
    expect(manifest).toMatchObject({ status: 'FAIL', actual: 'non-Error value thrown' })
  })

  it('rejects a driver labelled with a different test id', () => {
    const { exitCode, manifest } = runCodexSmoke(
      "export const requirement = 'R01'; export const test = 'PROV-03'; export async function run() { return { status: 'PASS', expected: 1, actual: 1 } }",
    )
    expect(exitCode).toBe(1)
    expect(manifest.status).toBe('FAIL')
  })
})
