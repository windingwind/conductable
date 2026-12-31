/**
 * Tests for the post-push audit of main: each scenario is a small commit graph served by a fake
 * GitHub API, covering accepted squash merges and every way a push can bypass the PR flow.
 */
import { describe, expect, it } from 'vitest'
import { checkMainPush, MAX_STEPS } from './check-main-via-pr.mjs'

const REPO = 'owner/conductable'

interface FakeCommit { parent: string | null; pulls?: Array<{ base?: string; repo?: string; merged?: boolean }> }

/** Builds a fake GitHub API from a commit graph: sha -> first parent + associated PRs. */
function fakeApi(graph: Record<string, FakeCommit>) {
  return {
    async firstParent(sha: string) {
      return graph[sha]?.parent ?? null
    },
    async pullsForCommit(sha: string) {
      return (graph[sha]?.pulls ?? []).map((pull, index) => ({
        number: index + 1,
        baseRef: pull.base ?? 'main',
        baseRepo: pull.repo ?? REPO,
        mergeCommitSha: sha,
        mergedAt: pull.merged === false ? null : '2026-12-31T00:00:00Z',
      }))
    },
  }
}

const merged = { pulls: [{}] }

describe('checkMainPush', () => {
  it('accepts an ordinary squash merge', async () => {
    const api = fakeApi({ b: { parent: 'a', ...merged } })
    expect(await checkMainPush({ before: 'a', after: 'b', forced: false }, api, REPO)).toEqual({ problems: [] })
  })

  it('accepts several squash merges pushed together', async () => {
    const api = fakeApi({ b: { parent: 'a', ...merged }, c: { parent: 'b', ...merged } })
    expect((await checkMainPush({ before: 'a', after: 'c', forced: false }, api, REPO)).problems).toEqual([])
  })

  it('rejects a direct commit', async () => {
    const api = fakeApi({ b: { parent: 'a' } })
    expect((await checkMainPush({ before: 'a', after: 'b', forced: false }, api, REPO)).problems).toHaveLength(1)
  })

  it('rejects the direct part of a mixed push', async () => {
    const api = fakeApi({ b: { parent: 'a', ...merged }, c: { parent: 'b' } })
    const { problems } = await checkMainPush({ before: 'a', after: 'c', forced: false }, api, REPO)
    expect(problems).toEqual([`c is not the squash-merge commit of a merged PR into ${REPO}@main`])
  })

  it('rejects a commit whose PR targeted another base or repository', async () => {
    const api = fakeApi({ b: { parent: 'a', pulls: [{ base: 'lane/L1' }, { repo: 'fork/conductable' }] } })
    expect((await checkMainPush({ before: 'a', after: 'b', forced: false }, api, REPO)).problems).toHaveLength(1)
  })

  it('rejects a commit associated only with an unmerged PR', async () => {
    const api = fakeApi({ b: { parent: 'a', pulls: [{ merged: false }] } })
    expect((await checkMainPush({ before: 'a', after: 'b', forced: false }, api, REPO)).problems).toHaveLength(1)
  })

  it('rejects a forced reset to an older merged commit', async () => {
    const api = fakeApi({ a: { parent: null, ...merged }, b: { parent: 'a', ...merged } })
    const { problems } = await checkMainPush({ before: 'b', after: 'a', forced: true }, api, REPO)
    expect(problems[0]).toMatch(/forced update/)
  })

  it('rejects a non-forced update where before is not an ancestor of after', async () => {
    const api = fakeApi({ a: { parent: null, ...merged }, b: { parent: 'a', ...merged } })
    const { problems } = await checkMainPush({ before: 'b', after: 'a', forced: false }, api, REPO)
    expect(problems[0]).toMatch(/not a first-parent ancestor/)
  })

  it('rejects recreating main', async () => {
    const api = fakeApi({ a: { parent: null, ...merged } })
    const { problems } = await checkMainPush({ before: '0000000', after: 'a', forced: false }, api, REPO)
    expect(problems[0]).toMatch(/created by push/)
  })

  it('refuses to trust unbounded pushes', async () => {
    const graph: Record<string, FakeCommit> = {}
    for (let i = 1; i <= MAX_STEPS + 1; i++) graph[`c${i}`] = { parent: `c${i - 1}`, ...merged }
    const head = `c${MAX_STEPS + 1}`
    const { problems } = await checkMainPush({ before: 'c0', after: head, forced: false }, fakeApi(graph), REPO)
    expect(problems[0]).toMatch(/more than/)
  })
})
