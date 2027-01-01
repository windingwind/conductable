/**
 * Deterministic §11 audit-matrix updater (`tools/audit-matrix`).
 *
 * Reads PR metadata and directive §11 evidence tables via `gh` (or injected fixtures)
 * and updates ONLY the `Commit`, `Regression Test ID` (managed `PR:` segment), and
 * `Result` columns of the per-finding audit evidence matrix (path passed by the caller), preserving human-authored
 * `Disposition`, local test coverage, and surrounding text verbatim. Zero external deps.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const FINDING_ID_RE = /\b(B[12]|M(?:1\d|[1-9])|m(?:1[01]|[1-9]))\b/g
const PR_REF_RE = /#(\d+)/g
const PR_TESTS_SEP = ' · PR: '
const PR_TESTS_PREFIX = 'PR: '

/**
 * Splits a Markdown table row into trimmed cell strings, respecting escaped pipes.
 * @param {string} line
 * @returns {string[] | null}
 */
export function parseTableRow(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null
  const inner = trimmed.slice(1, -1)
  const cells = []
  let current = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && inner[i + 1] === '|') {
      current += '\\|'
      i += 1
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

/** @param {readonly string[]} cells @returns {string} */
function formatTableRow(cells) {
  return `| ${cells.map((c) => c.replaceAll('\n', ' ').trim()).join(' | ')} |`
}

/** @param {readonly string[]} cells @returns {boolean} */
function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))
}

/**
 * Extracts PR numbers referenced in an `Owning PR` cell (e.g. `#12 (L2), #28`).
 * @param {string} cell
 * @returns {number[]}
 */
export function extractPrNumbers(cell) {
  const nums = new Set()
  for (const match of cell.matchAll(PR_REF_RE)) {
    const num = Number(match[1])
    if (Number.isInteger(num) && num > 0) nums.add(num)
  }
  return [...nums].toSorted((a, b) => a - b)
}

/**
 * Extracts atomic per-finding §11 table rows from Markdown text (a PR body or comment).
 * Never merges fields across separate rows/revisions.
 * @param {string} text
 * @returns {Map<string, { commit?: string, testId?: string, result?: string }>}
 */
export function parseSection11Tables(text) {
  const found = new Map()
  const lines = text.split(/\r?\n/)

  for (let i = 0; i < lines.length - 2; i += 1) {
    const header = parseTableRow(lines[i] ?? '')
    const sep = parseTableRow(lines[i + 1] ?? '')
    if (!header || !sep || !isSeparatorRow(sep) || header.length !== sep.length) continue

    const cols = classifyHeaderColumns(header)
    if (cols.finding < 0) continue

    let rowIdx = i + 2
    while (rowIdx < lines.length) {
      const cells = parseTableRow(lines[rowIdx] ?? '')
      if (!cells || cells.length !== header.length) break
      const findingCell = cells[cols.finding] ?? ''
      const ids = extractFindingIds(findingCell)
      const commit = cols.commit >= 0 ? cleanCell(cells[cols.commit]) : undefined
      const testId = cols.testId >= 0 ? cleanCell(cells[cols.testId]) : undefined
      const result = cols.result >= 0 ? cleanCell(cells[cols.result]) : undefined

      for (const id of ids) {
        found.set(id, {
          ...(commit ? { commit } : {}),
          ...(testId ? { testId } : {}),
          ...(result ? { result } : {}),
        })
      }
      rowIdx += 1
    }
    i = rowIdx - 1
  }

  return found
}

/**
 * Parses a PR JSON object (from `gh pr view`) into per-finding evidence records.
 * Keeps each tested revision atomic with its own result and never manufactures PASS.
 * @param {{
 *   number: number,
 *   state: string,
 *   mergeCommit?: { oid?: string } | null,
 *   headRefOid?: string,
 *   body?: string,
 *   comments?: Array<{ body?: string }>
 * }} pr
 * @returns {Map<string, { prNumber: number, state: string, commit: string, testId?: string, result?: string }>}
 */
export function extractPrFindingEvidence(pr) {
  const state = String(pr.state ?? 'OPEN').toUpperCase()
  const currentSha =
    state === 'MERGED'
      ? shortSha(pr.mergeCommit?.oid ?? pr.headRefOid ?? '')
      : shortSha(pr.headRefOid ?? '')

  const combined = parseSection11Tables(pr.body ?? '')
  for (const comment of pr.comments ?? []) {
    const fromComment = parseSection11Tables(comment.body ?? '')
    for (const [id, entry] of fromComment.entries()) {
      // Replace atomically so an earlier revision's result is never carried into a newer revision.
      combined.set(id, entry)
    }
  }

  const out = new Map()
  for (const [id, entry] of combined.entries()) {
    const testedCommit = entry.commit ? stripBackticks(entry.commit) : ''
    const commitLabel = formatCommitLabel(state, pr.number, currentSha, testedCommit)
    const testedSuffix = testedCommit && testedCommit !== currentSha ? ` at \`${testedCommit}\`` : ''
    const reportedResult = entry.result ?? '`NOT_VERIFIED`'
    const resultLabel = formatResultLabel(state, pr.number, `${reportedResult}${testedSuffix}`)
    out.set(id, {
      prNumber: pr.number,
      state,
      commit: commitLabel,
      ...(entry.testId ? { testId: entry.testId } : {}),
      result: resultLabel,
    })
  }
  return out
}

/**
 * Merges PR-sourced test IDs into the `Regression Test ID` cell without discarding
 * separately authored local test entries (e.g. `AUDIT-M10`).
 * @param {string} existingCell
 * @param {readonly string[]} prTestIds
 * @returns {string}
 */
export function mergeManagedTestIds(existingCell, prTestIds, hasMatchedEvidence = false) {
  const trimmed = existingCell.trim()
  if (prTestIds.length === 0) {
    if (!hasMatchedEvidence) return existingCell
    if (trimmed.startsWith(PR_TESTS_PREFIX)) return '—'
    const sepIdx = trimmed.indexOf(PR_TESTS_SEP)
    return sepIdx >= 0 ? trimmed.slice(0, sepIdx).trim() || '—' : existingCell
  }
  const managed = prTestIds.join('; ')
  if (trimmed === '' || trimmed === '—' || trimmed === '-') {
    return `${PR_TESTS_PREFIX}${managed}`
  }
  if (trimmed.startsWith(PR_TESTS_PREFIX)) {
    return `${PR_TESTS_PREFIX}${managed}`
  }
  const sepIdx = trimmed.indexOf(PR_TESTS_SEP)
  const localPrefix = sepIdx >= 0 ? trimmed.slice(0, sepIdx).trim() : trimmed
  return localPrefix.length > 0 ? `${localPrefix}${PR_TESTS_SEP}${managed}` : `${PR_TESTS_PREFIX}${managed}`
}

/**
 * Updates ONLY the `Commit`, `Regression Test ID` (managed PR segment), and `Result`
 * columns of the findings table in the audit evidence matrix, preserving `Disposition`,
 * local test coverage, and all other columns verbatim.
 * @param {string} markdown
 * @param {ReadonlyMap<number, {
 *   number: number,
 *   state: string,
 *   mergeCommit?: { oid?: string } | null,
 *   headRefOid?: string,
 *   body?: string,
 *   comments?: Array<{ body?: string }>
 * }>} prsByNumber
 * @returns {{ markdown: string, updatedFindings: string[] }}
 */
export function updateAuditMatrixMarkdown(markdown, prsByNumber) {
  const evidenceByPr = new Map()
  for (const [num, pr] of prsByNumber.entries()) {
    evidenceByPr.set(num, extractPrFindingEvidence(pr))
  }

  const lines = markdown.split('\n')
  const updatedFindings = []

  for (let i = 0; i < lines.length - 2; i += 1) {
    const header = parseTableRow(lines[i] ?? '')
    const sep = parseTableRow(lines[i + 1] ?? '')
    if (!header || !sep || !isSeparatorRow(sep) || header.length !== sep.length) continue

    const cols = findMatrixColumns(header)
    if (cols.id < 0 || cols.owningPr < 0 || cols.commit < 0 || cols.testId < 0 || cols.result < 0) {
      continue
    }

    let rowIdx = i + 2
    while (rowIdx < lines.length) {
      const cells = parseTableRow(lines[rowIdx] ?? '')
      if (!cells || cells.length !== header.length) break
      const findingId = (cells[cols.id] ?? '').trim()
      const prNumbers = extractPrNumbers(cells[cols.owningPr] ?? '')
      const matches = collectMatchesForFinding(findingId, prNumbers, prsByNumber, evidenceByPr)

      if (matches.length > 0) {
        const nextCells = [...cells]
        const hasMatchedEvidence = matches.some((m) => m.hasEvidence)
        const hasUnmergedPr = matches.some((m) => m.state !== 'MERGED')
        const existingCommitEmpty = isPlaceholder(cells[cols.commit])
        if (hasMatchedEvidence || hasUnmergedPr || existingCommitEmpty) {
          nextCells[cols.commit] = matches.map((m) => m.commit).join('; ')
        }
        const testIds = matches.map((m) => m.testId).filter((v) => Boolean(v))
        nextCells[cols.testId] = mergeManagedTestIds(cells[cols.testId] ?? '', testIds, hasMatchedEvidence)
        const nextResult = formatCombinedResult(matches, cells[cols.result] ?? '')
        if (nextResult !== null) {
          nextCells[cols.result] = nextResult
        }
        const formatted = formatTableRow(nextCells)
        if (formatted !== lines[rowIdx]) {
          lines[rowIdx] = formatted
          updatedFindings.push(findingId)
        }
      }
      rowIdx += 1
    }
    break
  }

  return { markdown: lines.join('\n'), updatedFindings }
}

/**
 * Fetches PR JSON objects using the authenticated `gh` CLI.
 * @param {readonly number[]} prNumbers
 * @returns {Map<number, Record<string, unknown>>}
 */
export function fetchPrsViaGh(prNumbers) {
  const result = new Map()
  for (const num of prNumbers) {
    const raw = execFileSync(
      'gh',
      ['pr', 'view', String(num), '--json', 'number,state,baseRefName,mergeCommit,headRefOid,body,comments'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const parsed = JSON.parse(raw)
    result.set(num, parsed)
  }
  return result
}

/**
 * Scans `matrixPath` for referenced PR numbers, fetches them, updates the 3 columns,
 * and writes or checks the file.
 * @param {{
 *   matrixPath: string,
 *   fetchPrs?: (prNumbers: readonly number[]) => ReadonlyMap<number, Record<string, unknown>>,
 *   checkOnly?: boolean
 * }} options
 * @returns {{ changed: boolean, updatedFindings: string[], prNumbers: number[] }}
 */
export function syncAuditMatrix(options) {
  const { matrixPath, fetchPrs = fetchPrsViaGh, checkOnly = false } = options
  if (!existsSync(matrixPath)) {
    throw new RangeError(`Audit matrix file not found: ${matrixPath}`)
  }
  const original = readFileSync(matrixPath, 'utf8')
  const prNumbers = collectAllPrNumbersFromMatrix(original)
  const prsByNumber = fetchPrs(prNumbers)
  const { markdown, updatedFindings } = updateAuditMatrixMarkdown(original, prsByNumber)
  const changed = markdown !== original

  if (!checkOnly && changed) {
    writeFileSync(matrixPath, markdown, 'utf8')
  }
  return { changed, updatedFindings, prNumbers }
}

/** @param {string} markdown @returns {number[]} */
export function collectAllPrNumbersFromMatrix(markdown) {
  const lines = markdown.split('\n')
  const all = new Set()
  for (let i = 0; i < lines.length - 2; i += 1) {
    const header = parseTableRow(lines[i] ?? '')
    const sep = parseTableRow(lines[i + 1] ?? '')
    if (!header || !sep || !isSeparatorRow(sep) || header.length !== sep.length) continue
    const cols = findMatrixColumns(header)
    if (cols.id < 0 || cols.owningPr < 0) continue

    let rowIdx = i + 2
    while (rowIdx < lines.length) {
      const cells = parseTableRow(lines[rowIdx] ?? '')
      if (!cells || cells.length !== header.length) break
      for (const n of extractPrNumbers(cells[cols.owningPr] ?? '')) all.add(n)
      rowIdx += 1
    }
    break
  }
  return [...all].toSorted((a, b) => a - b)
}

/** @param {readonly string[]} header */
function findMatrixColumns(header) {
  const lower = header.map((h) => h.toLowerCase())
  return {
    id: lower.findIndex((h) => h === 'id'),
    owningPr: lower.findIndex((h) => h.includes('owning pr')),
    commit: lower.findIndex((h) => h === 'commit'),
    testId: lower.findIndex((h) => h.includes('test id')),
    result: lower.findIndex((h) => h === 'result'),
  }
}

/** @param {readonly string[]} header */
function classifyHeaderColumns(header) {
  const lower = header.map((h) => h.toLowerCase())
  const finding = lower.findIndex((h) => h.includes('finding') || h.includes('item') || h === 'id')
  const commit = lower.findIndex((h) => h.includes('commit'))
  const testId = lower.findIndex((h) => h.includes('test') || h.includes('regression'))
  const resultIdx = lower.findIndex((h) => h.includes('result'))
  const result = resultIdx >= 0 ? resultIdx : lower.findIndex((h) => h === 'status')
  return { finding, commit, testId, result }
}

/** @param {string} text @returns {string[]} */
function extractFindingIds(text) {
  const ids = new Set()
  for (const match of text.matchAll(FINDING_ID_RE)) {
    if (match[1]) ids.add(match[1])
  }
  return [...ids]
}

/**
 * Collects evidence matches for one finding across all owning PRs present in `prsByNumber`.
 * Unmatched PRs only record their commit SHA and never fabricate a `PASS` result.
 * @param {string} findingId
 * @param {readonly number[]} prNumbers
 * @param {ReadonlyMap<number, Record<string, unknown>>} prsByNumber
 * @param {ReadonlyMap<number, Map<string, { prNumber: number, state: string, commit: string, testId?: string, result?: string }>>} evidenceByPr
 */
function collectMatchesForFinding(findingId, prNumbers, prsByNumber, evidenceByPr) {
  const matches = []
  for (const num of prNumbers) {
    const pr = prsByNumber.get(num)
    if (!pr) continue
    const perFinding = evidenceByPr.get(num)?.get(findingId)
    if (perFinding) {
      matches.push({ ...perFinding, hasEvidence: true })
      continue
    }
    const state = String(pr.state ?? 'OPEN').toUpperCase()
    const sha = shortSha(
      state === 'MERGED'
        ? String(/** @type {{ oid?: string } | null | undefined} */ (pr.mergeCommit)?.oid ?? pr.headRefOid ?? '')
        : String(pr.headRefOid ?? ''),
    )
    if (sha) {
      matches.push({
        prNumber: num,
        state,
        hasEvidence: false,
        commit: formatCommitLabel(state, num, sha, ''),
        result: state === 'MERGED' ? undefined : formatResultLabel(state, num, `pending \`#${num}\``),
      })
    }
  }
  return matches
}

/**
 * Formats the combined Result cell. Preserves existing cell when merged PRs provide no §11 row
 * (never manufacturing PASS), or falls back to `NOT_VERIFIED` if the existing cell is empty.
 * @param {readonly { state: string, result?: string }[]} matches
 * @param {string} existingResult
 * @returns {string | null}
 */
function formatCombinedResult(matches, existingResult) {
  const concrete = matches.map((m) => m.result).filter((r) => typeof r === 'string' && r.length > 0)
  if (concrete.length === 0) {
    const trimmed = existingResult.trim()
    return trimmed === '' || trimmed === '—' || trimmed === '-' ? '`NOT_VERIFIED`' : null
  }
  if (concrete.length === 1) return concrete[0] ?? null
  const allMerged = matches.every((m) => m.state === 'MERGED')
  const joined = concrete.join('; ')
  return allMerged ? joined : `\`OPEN\` (${joined})`
}

/** @param {string} state @param {number} prNum @param {string} currentSha @param {string} testedSha */
function formatCommitLabel(state, prNum, currentSha, testedSha) {
  const sha = currentSha || testedSha || 'unknown'
  const testedPart = testedSha && testedSha !== sha ? `, tested \`${testedSha}\`` : ''
  if (state === 'MERGED') return `\`${sha}\` (\`#${prNum}\`${testedPart})`
  if (state === 'CLOSED') return `closed head \`${sha}\` (\`#${prNum}\`${testedPart})`
  return `open head \`${sha}\` (\`#${prNum}\`${testedPart})`
}

/** @param {string} state @param {number} prNum @param {string} detail */
function formatResultLabel(state, prNum, detail) {
  if (state === 'MERGED') return detail
  if (state === 'CLOSED') return `\`CLOSED\` (unmerged PR \`#${prNum}\`: ${detail})`
  return `\`OPEN\` (PR \`#${prNum}\`: ${detail})`
}

/** @param {string} sha @returns {string} */
function shortSha(sha) {
  const trimmed = sha.trim()
  return trimmed.length > 12 ? trimmed.slice(0, 7) : trimmed
}

/** @param {string} value @returns {string} */
function stripBackticks(value) {
  return value.replaceAll('`', '').trim()
}

/** @param {string | undefined} cell @returns {boolean} */
function isPlaceholder(cell) {
  const trimmed = (cell ?? '').trim()
  return trimmed === '' || trimmed === '—' || trimmed === '-'
}

/** @param {string | undefined} cell @returns {string | undefined} */
function cleanCell(cell) {
  if (!cell) return undefined
  const trimmed = cell.trim()
  if (trimmed === '' || trimmed === '—' || trimmed === '-') return undefined
  return trimmed
}
