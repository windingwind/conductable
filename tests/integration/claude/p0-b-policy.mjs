/**
 * Pure approval policies, canonical action digest, and CLI/check validators for P0-B probes.
 *
 * Kept pure (no SDK/network I/O) so negative security cases (changed input, wrong session,
 * outside-workspace path, unrelated tool, replay) are verified deterministically in Vitest.
 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'

/** Expected Claude Code version bundled with @anthropic-ai/claude-agent-sdk@0.3.358. */
export const EXPECTED_BUNDLED_CLI_VERSION = '2.1.358'

const VALID_SCENARIOS = new Set(['1', '2', '3', 'all'])

/** Typed error thrown when P0-B CLI arguments or policy inputs are invalid. */
export class ProbeArgumentError extends Error {
  /** Machine-readable error code. */
  code = 'INVALID'
  constructor(message) {
    super(message)
    this.name = 'ProbeArgumentError'
  }
}

/** Typed error thrown when a P0-B probe fails an invariant or check. */
export class ProbeRuntimeError extends Error {
  /** Machine-readable error code. */
  code = 'FAILED'
  constructor(message) {
    super(message)
    this.name = 'ProbeRuntimeError'
  }
}

/** Validates `--scenario` CLI value; throws `ProbeArgumentError` for unknown values. */
export function parseScenarioArg(value) {
  if (!VALID_SCENARIOS.has(value)) {
    throw new ProbeArgumentError(`Unknown --scenario value "${String(value)}" (expected 1, 2, 3, or all).`)
  }
  return value
}

/** Computes a deterministic SHA-256 digest over canonicalized `{ toolName, input }`. */
export function canonicalActionDigest(toolName, input) {
  return createHash('sha256').update(canonicalJson({ toolName, input: input ?? {} })).digest('hex')
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const pairs = Object.entries(value)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
  return `{${pairs.join(',')}}`
}

/** Returns true only when `candidatePath` resolves strictly inside `workspaceRoot`. */
export function isPathInsideWorkspace(workspaceRoot, candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) return false
  const root = resolve(workspaceRoot)
  const target = resolve(root, candidatePath)
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Evaluates a live `canUseTool` request strictly against the P0-B.2 harmless fixture allowlist.
 * Denies outside-workspace paths, unexpected content, non-SDK MCP servers, and unrelated tools.
 */
export function createScopedApprovalPolicy(spec) {
  const expectedWritePath = resolve(spec.workspaceRoot, spec.allowedWritePath)
  return (toolName, input, opts) => {
    if (toolName === spec.allowedMcpTool) {
      const trustedSdk = opts?.mcpServer?.source === 'sdk' && opts?.mcpServer?.name === spec.allowedMcpServer
      return trustedSdk
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: 'Denied: MCP tool did not originate from trusted SDK server.' }
    }
    if (toolName === 'Write') {
      const rawPath = typeof input?.file_path === 'string' ? input.file_path : ''
      const content = typeof input?.content === 'string' ? input.content : ''
      const inside = isPathInsideWorkspace(spec.workspaceRoot, rawPath)
      const exactMatch = inside && resolve(spec.workspaceRoot, rawPath) === expectedWritePath && content === spec.expectedWriteContent
      return exactMatch
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: 'Denied by conductable P0-B scoped workspace policy.' }
    }
    return { behavior: 'deny', message: 'Denied: unrelated tool outside P0-B fixture scope.' }
  }
}

/**
 * Single-use gate binding a deferred approval to `(sessionId, toolUseId, toolName, actionDigest)`.
 * Shared by both resumed `PreToolUse` and `canUseTool` callbacks; rejects mismatches and replay.
 */
export function createDeferredApprovalGate(expected) {
  let consumed = false
  let approvedForToolUseId = null

  function verify(sessionId, toolUseId, toolName, input) {
    if (sessionId !== expected.sessionId) return { allowed: false, reason: 'session_mismatch' }
    if (toolUseId !== expected.toolUseId) return { allowed: false, reason: 'tool_use_id_mismatch' }
    if (toolName !== expected.toolName) return { allowed: false, reason: 'tool_name_mismatch' }
    if (canonicalActionDigest(toolName, input) !== expected.actionDigest) {
      return { allowed: false, reason: 'input_digest_mismatch' }
    }
    return { allowed: true, reason: 'matched' }
  }

  return {
    /** Evaluates the resumed `PreToolUse` hook; consumes the single-use approval on exact match. */
    evaluatePreToolUse(sessionId, toolUseId, toolName, input) {
      if (consumed) return { allowed: false, reason: 'replay_rejected' }
      const check = verify(sessionId, toolUseId, toolName, input)
      if (!check.allowed) return check
      consumed = true
      approvedForToolUseId = toolUseId
      return check
    },
    /** Evaluates the resumed `canUseTool` callback; never allows unrelated or unverified actions. */
    evaluateCanUseTool(sessionId, toolUseId, toolName, input) {
      if (approvedForToolUseId !== toolUseId) return { allowed: false, reason: 'unapproved_tool_call' }
      const check = verify(sessionId, toolUseId, toolName, input)
      if (check.allowed) approvedForToolUseId = null
      return check
    },
  }
}

/**
 * Policy for the initial P0-B.3 `PreToolUse` hook: computes the trusted fixture digest
 * independently and defers ONLY the exact fixture Write; denies unrelated tools and mismatches.
 */
export function createInitialDeferHookPolicy(spec) {
  const resolvedTarget = resolve(spec.workspaceRoot, spec.targetPath)
  const expectedDigest = canonicalActionDigest('Write', {
    file_path: resolvedTarget,
    content: spec.expectedContent,
  })
  return {
    expectedDigest,
    evaluate(toolName, input) {
      if (toolName !== 'Write') return { decision: 'deny', reason: 'unrelated_tool' }
      const rawPath = typeof input?.file_path === 'string' ? input.file_path : ''
      const content = typeof input?.content === 'string' ? input.content : ''
      const inside = isPathInsideWorkspace(spec.workspaceRoot, rawPath)
      if (!inside || resolve(spec.workspaceRoot, rawPath) !== resolvedTarget) {
        return { decision: 'deny', reason: 'path_mismatch' }
      }
      if (content !== spec.expectedContent) return { decision: 'deny', reason: 'content_mismatch' }
      if (canonicalActionDigest(toolName, input) !== expectedDigest) {
        return { decision: 'deny', reason: 'digest_mismatch' }
      }
      return { decision: 'defer', reason: 'matched_fixture_write' }
    },
  }
}

/** Throws `ProbeRuntimeError` if `checks` is empty or contains any non-true entry. */
export function assertAllChecksPassed(label, checks) {
  const entries = Object.entries(checks ?? {})
  if (entries.length === 0) throw new ProbeRuntimeError(`${label}: no checks recorded.`)
  const failed = entries.filter(([, v]) => v !== true).map(([k]) => k)
  if (failed.length > 0) {
    throw new ProbeRuntimeError(`${label}: failed checks [${failed.join(', ')}].`)
  }
}
