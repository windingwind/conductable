import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acquireHostLock } from './host-lock.mjs'

let root: string
let lockDir: string
const quiet = () => {}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'host-lock-'))
  lockDir = join(root, 'nested', 'host-suite.lock')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const writeOwner = (pid: number, label = 'other') => {
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid, label, startedAt: '2027-01-01T00:00:00.000Z' }))
}

describe('acquireHostLock', () => {
  it('takes a free lock, records the owner and removes it on release', async () => {
    const release = await acquireHostLock({ label: 'host', lockDir, pid: 4242, log: quiet })
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'))).toMatchObject({ pid: 4242, label: 'host' })
    release()
    expect(existsSync(lockDir)).toBe(false)
    release() // idempotent
  })

  it('waits while a live owner holds the lock and acquires after it is released', async () => {
    writeOwner(1111)
    const waits: number[] = []
    const release = await acquireHostLock({
      label: 'probes',
      lockDir,
      pid: 2222,
      isAlive: () => true,
      sleep: async ms => {
        waits.push(ms)
        rmSync(lockDir, { recursive: true, force: true }) // the holder finishes during the first wait
      },
      log: quiet,
    })
    expect(waits).toEqual([2000])
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(2222)
    release()
  })

  it('takes over a lock whose owner process is gone', async () => {
    writeOwner(999_999)
    const logs: string[] = []
    const release = await acquireHostLock({ label: 'host', lockDir, pid: 3333, isAlive: () => false, log: m => logs.push(m) })
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(3333)
    expect(logs.join('\n')).toContain('stale lock of pid 999999')
    release()
  })

  it('takes over an orphaned lock directory without an owner file after the grace period', async () => {
    mkdirSync(lockDir, { recursive: true })
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockDir, old, old)
    const release = await acquireHostLock({ label: 'host', lockDir, pid: 4444, log: quiet })
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(4444)
    release()
  })

  it('times out naming the holder and leaves its lock in place', async () => {
    writeOwner(5555, 'ci host')
    let clock = 0
    await expect(
      acquireHostLock({
        label: 'host',
        lockDir,
        pid: 6666,
        timeoutMs: 5000,
        now: () => clock,
        sleep: async ms => void (clock += ms),
        isAlive: () => true,
        log: quiet,
      }),
    ).rejects.toThrow(/held by pid 5555 \(ci host/)
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(5555)
  })

  it('release does not remove a lock that another process owns by then', async () => {
    const release = await acquireHostLock({ label: 'host', lockDir, pid: 7777, log: quiet })
    writeOwner(8888) // e.g. taken over after this process was presumed dead
    release()
    expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(8888)
  })
})
