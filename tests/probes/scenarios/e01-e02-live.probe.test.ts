/**
 * Live-tier three-harness E01 and E02 scenario probes (`tests/probes/scenarios/`, ADR-0008).
 *
 * Runs E01 (real DSH + Codex + Claude install/uninstall/reload isolation) and E02 (real DSH +
 * Codex + Claude active messaging ring with 0 conductor relay) serially under the host lock.
 * Reports `NOT_VERIFIED` cleanly with zero launches when isolated test homes are absent.
 */
import { describe, expect, it } from 'vitest'
import { runLiveE01, runLiveE02 } from './e01-e02-live.js'

describe('Wave-2 live-tier E01 & E02 three-harness probes (DSH + Codex + Claude)', () => {
  it('E01 (live): isolates provider install, uninstall, and reload across real DSH, Codex, and Claude', async (ctx) => {
    const res = await runLiveE01()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 300_000)

  it('E02 (live): exchanges active messages and linked replies across real DSH, Codex, and Claude with 0 conductor relay', async (ctx) => {
    const res = await runLiveE02()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 360_000)
})
