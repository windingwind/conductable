/**
 * Post-push audit of `main`: every commit a push introduces must be the squash-merge commit of a
 * merged pull request that targeted `main` of this repository.
 *
 * Why: branch protection is unavailable for this private repository on the current GitHub plan, so
 * direct or forced pushes cannot be prevented. This check only DETECTS them after the fact; a
 * failure must be repaired by reverting through a PR. The repository allows squash merges only,
 * so each merged PR adds exactly one first-parent commit and rebase/merge-commit pushes fail here.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** Upper bound on first-parent steps walked for one push; larger pushes are reported, not trusted. */
export const MAX_STEPS = 200
const ZERO_SHA = /^0+$/

/**
 * @typedef {{ number: number, baseRef: string, baseRepo: string, mergeCommitSha: string | null, mergedAt: string | null }} PullRef
 * @typedef {{ firstParent(sha: string): Promise<string | null>, pullsForCommit(sha: string): Promise<PullRef[]> }} CommitApi
 * @typedef {{ before: string, after: string, forced: boolean }} PushEvent
 */

/**
 * Lists the commits a push introduced, oldest first, by walking first parents from `after` to
 * `before`. Returns an error string when `before` is not on that chain (reset or rewrite).
 * @param {PushEvent} push
 * @param {CommitApi} api
 * @returns {Promise<{ commits: string[] } | { error: string }>}
 */
export async function introducedCommits(push, api) {
  const commits = []
  let current = push.after
  while (current !== push.before) {
    if (commits.length >= MAX_STEPS) return { error: `more than ${MAX_STEPS} commits pushed at once` }
    commits.push(current)
    const parent = await api.firstParent(current)
    if (parent === null) return { error: `${push.before} is not a first-parent ancestor of ${push.after} (reset or history rewrite)` }
    current = parent
  }
  return { commits: commits.toReversed() }
}

/**
 * True when `sha` is the merge commit of a merged PR into `main` of `repo`.
 * @param {string} sha
 * @param {PullRef[]} pulls
 * @param {string} repo `owner/name`
 */
export function isSquashMergeIntoMain(sha, pulls, repo) {
  return pulls.some(pull =>
    pull.mergedAt !== null && pull.baseRef === 'main' && pull.baseRepo === repo && pull.mergeCommitSha === sha)
}

/**
 * Audits one push to `main`. An empty `problems` list means every introduced commit is accounted for.
 * @param {PushEvent} push
 * @param {CommitApi} api
 * @param {string} repo `owner/name`
 * @returns {Promise<{ problems: string[] }>}
 */
export async function checkMainPush(push, api, repo) {
  if (push.forced) return { problems: [`forced update ${push.before} -> ${push.after}`] }
  if (ZERO_SHA.test(push.before)) return { problems: ['branch created by push; main must not be recreated'] }
  const walk = await introducedCommits(push, api)
  if ('error' in walk) return { problems: [walk.error] }
  const problems = []
  for (const sha of walk.commits) {
    if (!isSquashMergeIntoMain(sha, await api.pullsForCommit(sha), repo)) {
      problems.push(`${sha} is not the squash-merge commit of a merged PR into ${repo}@main`)
    }
  }
  return { problems }
}

/**
 * GitHub REST adapter backed by the `gh` CLI (uses `GH_TOKEN` in CI).
 * @param {string} repo
 * @returns {CommitApi}
 */
export function ghCommitApi(repo) {
  return {
    async firstParent(sha) {
      return gh(`repos/${repo}/commits/${sha}`, '.parents[0].sha // ""') || null
    },
    async pullsForCommit(sha) {
      const jq = '[.[] | {number, baseRef: .base.ref, baseRepo: .base.repo.full_name, mergeCommitSha: .merge_commit_sha, mergedAt: .merged_at}]'
      return JSON.parse(gh(`repos/${repo}/commits/${sha}/pulls`, jq))
    },
  }
}

/** Runs `gh api <path> --jq <jq>` and returns trimmed stdout. */
function gh(path, jq) {
  return execFileSync('gh', ['api', path, '--jq', jq], { encoding: 'utf8' }).trim()
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'))
  const repo = process.env.GITHUB_REPOSITORY ?? ''
  const push = { before: event.before, after: event.after, forced: Boolean(event.forced) }
  const { problems } = await checkMainPush(push, ghCommitApi(repo), repo)
  for (const problem of problems) console.log(`::error title=main not via PR::${problem}`)
  process.exit(problems.length === 0 ? 0 : 1)
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
