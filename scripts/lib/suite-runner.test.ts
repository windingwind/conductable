import { describe, expect, it } from 'vitest'
import { EXIT, discover, pendingMarkerPath, runSuite, validateReport } from './suite-runner.mjs'

const passingReport = { numTotalTests: 3, numPassedTests: 3, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 }

/** Fake runner dependencies; `files` maps glob patterns to matches, `childStatus` is vitest's exit. */
function fakeDeps(options: { files?: string[]; pending?: string[]; childStatus?: number; report?: unknown } = {}) {
  const written: string[] = []
  const removed: string[] = []
  const logs: string[] = []
  const deps = {
    suites: { contract: ['tests/contracts/**/*.test.ts'] },
    pending: options.pending ?? [],
    glob: () => options.files ?? [],
    spawn: () => options.childStatus ?? 0,
    readReport: () => options.report ?? passingReport,
    removeFile: (path: string) => void removed.push(path),
    writeMarker: (path: string) => void written.push(path),
    log: (message: string) => void logs.push(message),
  }
  return { deps, written, removed, logs }
}

describe('discover', () => {
  it('runs a non-pending suite that has files', () => {
    expect(discover('contract', fakeDeps({ files: ['a.test.ts'] }).deps)).toEqual({ kind: 'run', files: ['a.test.ts'] })
  })
  it('treats an empty pending suite as pending', () => {
    expect(discover('contract', fakeDeps({ pending: ['contract'] }).deps)).toEqual({ kind: 'pending' })
  })
  it('fails when a non-pending suite loses its last test file', () => {
    expect(discover('contract', fakeDeps().deps)).toMatchObject({ kind: 'error', message: expect.stringMatching(/coverage disappeared/) })
  })
  it('requires retiring the pending exemption once tests exist', () => {
    const deps = fakeDeps({ files: ['a.test.ts'], pending: ['contract'] }).deps
    expect(discover('contract', deps)).toMatchObject({ kind: 'error', message: expect.stringMatching(/remove it from/) })
  })
  it('rejects unknown suites', () => {
    expect(discover('nope', fakeDeps().deps)).toMatchObject({ kind: 'error' })
  })
})

describe('validateReport', () => {
  it('accepts a report with passing tests only', () => {
    expect(validateReport(passingReport)).toEqual([])
  })
  it('rejects an empty or stale report without counters', () => {
    expect(validateReport({})).toEqual([expect.stringMatching(/lacks integer counters/)])
    expect(validateReport(undefined)).toHaveLength(1)
  })
  it('rejects skipped and todo tests', () => {
    expect(validateReport({ ...passingReport, numPendingTests: 1, numTodoTests: 2 })).toEqual(['1 skipped', '2 todo'])
  })
  it('rejects a run where nothing passed', () => {
    expect(validateReport({ ...passingReport, numTotalTests: 0, numPassedTests: 0 })).toEqual(['no test passed'])
  })
})

describe('runSuite', () => {
  it('passes a populated suite with a valid report', () => {
    expect(runSuite('contract', fakeDeps({ files: ['a.test.ts'] }).deps)).toBe(EXIT.PASS)
  })
  it('propagates an ordinary vitest failure as FAIL', () => {
    expect(runSuite('contract', fakeDeps({ files: ['a.test.ts'], childStatus: 1 }).deps)).toBe(EXIT.FAIL)
  })
  it('never turns a child exit 3 into PENDING', () => {
    const { deps, written } = fakeDeps({ files: ['a.test.ts'], childStatus: 3 })
    expect(runSuite('contract', deps)).toBe(EXIT.FAIL)
    expect(written).toEqual([])
  })
  it('fails on an empty report even when vitest exits 0', () => {
    expect(runSuite('contract', fakeDeps({ files: ['a.test.ts'], report: {} }).deps)).toBe(EXIT.FAIL)
  })
  it('writes the pending marker only for pending discovery', () => {
    const { deps, written, removed } = fakeDeps({ pending: ['contract'] })
    expect(runSuite('contract', deps)).toBe(EXIT.PENDING)
    expect(written).toEqual([pendingMarkerPath('contract')])
    expect(removed).toContain(pendingMarkerPath('contract'))
  })
  it('deletes the previous report before running so counters are fresh', () => {
    const { deps, removed } = fakeDeps({ files: ['a.test.ts'] })
    runSuite('contract', deps)
    expect(removed).toContain('artifacts/tmp/vitest-contract.json')
  })
})
