/**
 * Tests for the gate runner's decision logic: which suites may be pending, and which vitest reports
 * count as evidence. Vitest is never spawned; all I/O is faked.
 */
import { describe, expect, it } from 'vitest'
import { EXIT, discover, pendingMarkerPath, resolvePnpmCandidates, runSuite, spawnPnpm, validateReport } from './suite-runner.mjs'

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
  it('accepts a report where every test passed', () => {
    expect(validateReport(passingReport)).toEqual([])
  })
  it('rejects an empty or stale report without counters', () => {
    expect(validateReport({})).toEqual([expect.stringMatching(/lacks non-negative integer counters/)])
    expect(validateReport(undefined)).toHaveLength(1)
  })
  it('rejects negative or fractional counters', () => {
    expect(validateReport({ ...passingReport, numFailedTests: -1 })).toEqual([expect.stringMatching(/numFailedTests/)])
    expect(validateReport({ ...passingReport, numPassedTests: 2.5 })).toEqual([expect.stringMatching(/numPassedTests/)])
  })
  it('rejects a run with zero total even if passed is positive', () => {
    expect(validateReport({ ...passingReport, numTotalTests: 0, numPassedTests: 1 })).toEqual(['no test ran'])
  })
  it('rejects a run where passed does not equal total', () => {
    expect(validateReport({ ...passingReport, numTotalTests: 3, numPassedTests: 1 })).toEqual(['1 of 3 tests passed'])
  })
  it('rejects failed, skipped and todo tests', () => {
    const report = { numTotalTests: 4, numPassedTests: 4, numFailedTests: 1, numPendingTests: 1, numTodoTests: 2 }
    expect(validateReport(report)).toEqual(['numFailedTests=1', 'numPendingTests=1', 'numTodoTests=2'])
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

describe('resolvePnpmCandidates and spawnPnpm', () => {
  const pnpmArgs = ['exec', 'vitest', 'run', '--project', 'compat']

  it('prefers node + npm_execpath for JS entrypoints and falls back to corepack pnpm', () => {
    const { candidates, skipped } = resolvePnpmCandidates(pnpmArgs, {
      env: { npm_execpath: '/fake/corepack/pnpm/11.28.5/bin/pnpm.mjs' },
      nodeExecPath: '/fake/node',
      fileExists: () => true,
    })
    expect(skipped).toEqual([])
    expect(candidates.map(c => [c.command, c.args])).toEqual([
      ['/fake/node', ['/fake/corepack/pnpm/11.28.5/bin/pnpm.mjs', ...pnpmArgs]],
      ['corepack', ['pnpm', ...pnpmArgs]],
    ])
  })

  it('invokes non-JS npm_execpath directly without node wrapper', () => {
    const { candidates } = resolvePnpmCandidates(pnpmArgs, {
      env: { npm_execpath: '/fake/bin/pnpm' },
      nodeExecPath: '/fake/node',
      fileExists: () => true,
    })
    expect(candidates[0]).toMatchObject({ command: '/fake/bin/pnpm', args: pnpmArgs })
  })

  it('uses corepack pnpm when npm_execpath is unset and never bare pnpm', () => {
    const calls: Array<[string, string[]]> = []
    const status = spawnPnpm(pnpmArgs, {
      env: {},
      nodeExecPath: '/fake/node',
      fileExists: () => false,
      spawnSync: (command, args) => {
        calls.push([command, args])
        return { status: 0 }
      },
      log: () => {},
    })
    expect(status).toBe(EXIT.PASS)
    expect(calls).toEqual([['corepack', ['pnpm', ...pnpmArgs]]])
  })

  it('propagates vitest non-zero exit from npm_execpath without double-running corepack', () => {
    const calls: Array<[string, string[]]> = []
    const status = spawnPnpm(pnpmArgs, {
      env: { npm_execpath: '/fake/pnpm.mjs' },
      nodeExecPath: '/fake/node',
      fileExists: () => true,
      spawnSync: (command, args) => {
        calls.push([command, args])
        return { status: 1 }
      },
      log: () => {},
    })
    expect(status).toBe(EXIT.FAIL)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe('/fake/node')
  })

  it('falls back to corepack pnpm when npm_execpath is missing or fails to spawn', () => {
    const calls: Array<[string, string[]]> = []
    const status = spawnPnpm(pnpmArgs, {
      env: { npm_execpath: '/fake/missing/pnpm.mjs' },
      nodeExecPath: '/fake/node',
      fileExists: () => false,
      spawnSync: (command, args) => {
        calls.push([command, args])
        return { status: 0 }
      },
      log: () => {},
    })
    expect(status).toBe(EXIT.PASS)
    expect(calls).toEqual([['corepack', ['pnpm', ...pnpmArgs]]])
  })

  it('fails with a clear diagnostic when neither npm_execpath nor corepack pnpm can launch', () => {
    const logs: string[] = []
    const status = spawnPnpm(pnpmArgs, {
      env: { npm_execpath: '/fake/bin/pnpm' },
      nodeExecPath: '/fake/node',
      fileExists: () => true,
      spawnSync: command => ({ status: null, error: new Error(`spawn ${command} ENOENT`) }),
      log: message => void logs.push(message),
    })
    expect(status).toBe(EXIT.FAIL)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/unable to launch pnpm/)
    expect(logs[0]).toMatch(/npm_execpath/)
    expect(logs[0]).toMatch(/corepack pnpm/)
  })
})
