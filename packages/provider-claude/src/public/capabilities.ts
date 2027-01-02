/**
 * Capability matrix evaluation, discovery filters, and receipt helpers for `@conductable/provider-claude`.
 *
 * Kept separate from `ClaudeRuntimeProvider` so policy/filtering helpers stay pure and easy to test.
 */
import {
  conductableError,
  type CommandReceiptV1,
  type ConductableErrorCode,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  CapabilityState,
  DiscoverQueryV1,
  SESSION_CAPABILITIES,
  SessionConnectivity,
} from '@conductable/api-v1/session'
import type { ClaudeSessionRecord } from '../domain/session-store.js'
import { CLAUDE_SUPPORTED_CAPABILITIES } from '../domain/types.js'

/** Builds a rejected `CommandReceiptV1` with a stable v1 error code and safe detail. */
export function rejectReceipt(
  requestId: RequestId,
  code: ConductableErrorCode,
  message: string,
  detail?: Readonly<Record<string, unknown>>,
): CommandReceiptV1 {
  return { requestId, status: 'rejected', error: conductableError(code, message, detail) }
}

/** Returns true when `record` satisfies the optional filters in `DiscoverQueryV1`. */
export function matchesDiscoverQuery(record: ClaudeSessionRecord, query?: DiscoverQueryV1): boolean {
  if (!query) return true
  if (query.lifecycle && !query.lifecycle.includes(record.lifecycle)) return false
  if (query.ownership && !query.ownership.includes(record.ownership)) return false
  if (query.workspaceRoot && record.workspace.rootPath !== query.workspaceRoot) return false
  return true
}

/** Evaluates supported/available/authorized axes for one v1 session capability. */
export function evaluateCapability(
  cap: (typeof SESSION_CAPABILITIES)[number],
  connectivity: SessionConnectivity,
  disposed: boolean,
  record?: ClaudeSessionRecord,
): CapabilityState {
  if (!CLAUDE_SUPPORTED_CAPABILITIES.includes(cap)) {
    return { supported: false, available: false, authorized: false, reason: 'Not supported by Claude Code adapter.' }
  }
  const online = !disposed && connectivity === 'connected'
  const isMutating =
    cap === 'session.send' ||
    cap === 'session.interrupt' ||
    cap === 'session.detach' ||
    cap === 'request.approval'
  if (record?.ownership === 'observed' && isMutating) {
    return { supported: true, available: online, authorized: false, reason: 'Observed sessions are read-only.' }
  }
  const available =
    cap === 'session.interrupt' && record ? online && record.activity === 'running' : online
  return { supported: true, available, authorized: true }
}
