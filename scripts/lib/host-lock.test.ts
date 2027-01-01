import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

const owners = () => readdirSync(lockDir).map(file => JSON.parse(readFileSync(join(lockDir, file), 'utf8')))
const seedOwner = (pid: number, label = 'other', pgid = pid) => {
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'owner-0000000000000000.json'), JSON.stringify({ kind: 'conductable-host-suite-lock/v1', pid, pgid, label, startedAt: '2027-01-01T00:00:00.000Z' }))
}

describe('acquireHostLock', () => {
  it('takes a free lock with exactly one owner file and removes it on release', async () => {
    const lock = await acquireHostLock({ label: 'host', pgid: 1, lockDir, pid: 4242, log: quiet })
    expect(owners()).toMatchObject([{ kind: 'conductable-host-suite-lock/v1', pid: 4242, pgid: 1, label: 'host' }])
    lock.release()
    expect(existsSync(lockDir)).toBe(false)
    lock.release() // idempotent
    expect(readdirSync(join(root, 'nested'))).toEqual([]) // no staging leftovers
  })

  it('waits while a live owner holds the lock and acquires after it is released', async () => {
    seedOwner(1111)
    const waits: number[] = []
    const lock = await acquireHostLock({
      label: 'probes',
      pgid: 1,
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
    expect(owners()).toMatchObject([{ pid: 2222 }])
    lock.release()
  })

  it('keeps waiting while the wrapper is gone but the command process group still runs', async () => {
    seedOwner(1111, 'ci host', 1112)
    let polls = 0
    const lock = await acquireHostLock({
      label: 'host',
      pgid: 1,
      lockDir,
      pid: 3333,
      isAlive: target => target === -1112 && polls < 2,
      sleep: async () => void polls++,
      log: quiet,
    })
    expect(polls).toBe(2) // held until the group was gone, then taken over
    expect(owners()).toMatchObject([{ pid: 3333 }])
    lock.release()
  })

  it('takes over a lock whose owner and command group are gone', async () => {
    seedOwner(999_999, 'old', 999_998)
    const logs: string[] = []
    const lock = await acquireHostLock({ label: 'host', pgid: 1, lockDir, pid: 3333, isAlive: () => false, log: m => logs.push(m) })
    expect(owners()).toMatchObject([{ pid: 3333 }])
    expect(logs.join('\n')).toContain('took over stale lock of pid 999999')
    lock.release()
  })

  it('replaces an empty leftover lock directory', async () => {
    mkdirSync(lockDir, { recursive: true })
    const lock = await acquireHostLock({ label: 'host', pgid: 1, lockDir, pid: 4444, log: quiet })
    expect(owners()).toMatchObject([{ pid: 4444 }])
    lock.release()
  })

  it('refuses a directory with foreign content and leaves it untouched', async () => {
    mkdirSync(lockDir, { recursive: true })
    writeFileSync(join(lockDir, 'sentinel.txt'), 'keep me')
    await expect(acquireHostLock({ label: 'host', pgid: 1, lockDir, pid: 5555, log: quiet })).rejects.toThrow(/unexpected entries \(sentinel\.txt\)/)
    expect(readFileSync(join(lockDir, 'sentinel.txt'), 'utf8')).toBe('keep me')
  })

  it('refuses a foreign file that matches the owner file name and leaves it untouched', async () => {
    mkdirSync(lockDir, { recursive: true })
    const foreign = join(lockDir, 'owner-0123456789abcdef.json')
    writeFileSync(foreign, JSON.stringify({ pid: 999_999, note: 'not a lock owner' }))
    await expect(acquireHostLock({ label: 'host', pgid: 1, lockDir, pid: 5556, isAlive: () => false, log: quiet })).rejects.toThrow(/not an owner file/)
    expect(JSON.parse(readFileSync(foreign, 'utf8')).note).toBe('not a lock owner')
  })

  it('retries instead of failing when the holder releases between listing and reading the owner', async () => {
    const holder = await acquireHostLock({ label: 'A', pgid: 1, lockDir, pid: 8001, log: quiet })
    let released = false
    const lock = await acquireHostLock({
      label: 'B',
      pgid: 1,
      lockDir,
      pid: 8002,
      isAlive: () => true,
      log: quiet,
      afterList: () => {
        if (!released) {
          released = true
          holder.release() // A releases after B listed its owner file but before B reads it
        }
      },
    })
    expect(released).toBe(true)
    expect(owners()).toMatchObject([{ pid: 8002 }])
    lock.release()
  })

  it('lets only one of two waiters take over the same stale owner', async () => {
    seedOwner(999_999)
    let releaseA!: () => void
    const aPaused = new Promise<void>(resolve => (releaseA = resolve))
    let aReachedTakeover!: () => void
    const aAtBarrier = new Promise<void>(resolve => (aReachedTakeover = resolve))
    const heldBy = new Set<number>()
    const isAlive = (target: number) => heldBy.has(target)
    const a = acquireHostLock({
      label: 'A',
      pgid: 1,
      lockDir,
      pid: 7001,
      isAlive,
      log: quiet,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 5))),
      beforeTakeover: async () => {
        aReachedTakeover()
        await aPaused // A decided to take over the dead owner, then stalls
      },
    })
    await aAtBarrier
    const b = await acquireHostLock({ label: 'B', pgid: 1, lockDir, pid: 7002, isAlive, log: quiet })
    heldBy.add(7002) // B now runs its command
    releaseA()
    let aHolds = false
    const aDone = a.then(lock => {
      aHolds = true
      return lock
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(aHolds).toBe(false) // A's stale unlink lost; it waits for B instead of removing B's lock
    expect(owners()).toMatchObject([{ pid: 7002 }])
    heldBy.delete(7002)
    b.release()
    const lockA = await aDone
    expect(owners()).toMatchObject([{ pid: 7001 }])
    lockA.release()
  })

  it('times out naming the holder and leaves its lock in place', async () => {
    seedOwner(5555, 'ci host')
    let clock = 0
    await expect(
      acquireHostLock({
        label: 'host',
        pgid: 1,
        lockDir,
        pid: 6666,
        timeoutMs: 5000,
        now: () => clock,
        sleep: async ms => void (clock += ms),
        isAlive: () => true,
        log: quiet,
      }),
    ).rejects.toThrow(/held by pid 5555 \(ci host/)
    expect(owners()).toMatchObject([{ pid: 5555 }])
  })
})

describe('with-host-lock.mjs', () => {
  const wrapper = resolve(import.meta.dirname, '..', 'with-host-lock.mjs')
  const run = (label: string, script: string) =>
    spawn(process.execPath, [wrapper, label, process.execPath, '-e', script], {
      env: { ...process.env, CONDUCTABLE_HOST_LOCK: lockDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>(done => child.on('exit', code => done(code)))

  it('keeps the lock while the command runs after the wrapper is killed', async () => {
    const markers = join(root, 'markers')
    mkdirSync(markers)
    const first = run('first', `const f=require('fs');f.writeFileSync(${JSON.stringify(join(markers, 'a-start'))},String(Date.now()));setTimeout(()=>f.writeFileSync(${JSON.stringify(join(markers, 'a-end'))},String(Date.now())),1500)`)
    while (!existsSync(join(markers, 'a-start'))) await new Promise(r => setTimeout(r, 20))
    first.kill('SIGKILL') // the wrapper only; its command keeps running in its own group
    await exited(first)
    const second = run('second', `require('fs').writeFileSync(${JSON.stringify(join(markers, 'b-start'))},String(Date.now()))`)
    expect(await exited(second)).toBe(0)
    const aEnd = Number(readFileSync(join(markers, 'a-end'), 'utf8'))
    const bStart = Number(readFileSync(join(markers, 'b-start'), 'utf8'))
    expect(bStart).toBeGreaterThanOrEqual(aEnd)
  }, 20_000)

  it('holds the lock until descendants of an exited command have exited', async () => {
    const markers = join(root, 'markers2')
    mkdirSync(markers)
    const grandchild = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(join(markers, 'gc-end'))},String(Date.now())),1500)`
    const first = run('parent', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'}).unref();require('fs').writeFileSync(${JSON.stringify(join(markers, 'p-start'))},'1')`)
    while (!existsSync(join(markers, 'p-start'))) await new Promise(r => setTimeout(r, 20))
    const second = run('second', `require('fs').writeFileSync(${JSON.stringify(join(markers, 'b-start'))},String(Date.now()))`)
    expect(await exited(first)).toBe(0)
    expect(await exited(second)).toBe(0)
    expect(Number(readFileSync(join(markers, 'b-start'), 'utf8'))).toBeGreaterThanOrEqual(Number(readFileSync(join(markers, 'gc-end'), 'utf8')))
  }, 20_000)

  it('stops leftover processes after the grace period and then releases', async () => {
    const leftover = `setTimeout(()=>{},60000)`
    const child = spawn(process.execPath, [wrapper, 'leaky', process.execPath, '-e', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(leftover)}],{stdio:'ignore'}).unref()`], {
      env: { ...process.env, CONDUCTABLE_HOST_LOCK: lockDir, CONDUCTABLE_HOST_LOCK_GRACE_MS: '300' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', chunk => (stderr += chunk))
    expect(await exited(child)).toBe(0)
    expect(stderr).toContain('sending SIGTERM')
    expect(existsSync(lockDir)).toBe(false)
  }, 20_000)

  it('cancels a waiting run on SIGTERM without starting its command or disturbing the holder', async () => {
    const markers = join(root, 'markers3')
    mkdirSync(markers)
    const a = run('A', `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(join(markers, 'a-end'))},'1'),1500)`)
    while (!existsSync(lockDir)) await new Promise(r => setTimeout(r, 20))
    const b = run('B', `require('fs').writeFileSync(${JSON.stringify(join(markers, 'b-ran'))},'1')`)
    let bErr = ''
    b.stderr?.on('data', chunk => (bErr += chunk))
    while (!bErr.includes('waiting for pid')) await new Promise(r => setTimeout(r, 20))
    b.kill('SIGTERM')
    expect(await exited(b)).toBe(143)
    expect(await exited(a)).toBe(0)
    expect(existsSync(join(markers, 'a-end'))).toBe(true)
    await new Promise(r => setTimeout(r, 300))
    expect(existsSync(join(markers, 'b-ran'))).toBe(false)
    expect(existsSync(lockDir)).toBe(false)
  }, 20_000)

  it('passes the command exit code through and releases the lock', async () => {
    expect(await exited(run('exit', 'process.exit(7)'))).toBe(7)
    expect(existsSync(lockDir)).toBe(false)
  })
})
