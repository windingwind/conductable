/** Type declarations for `prov-03-smoke.mjs` so strict Vitest TypeScript tests typecheck without `any`. */
export interface Prov03ApprovalSpec {
  readonly expectedAllowDigest: string
  readonly expectedDenyDigest: string
}

export interface Prov03ApprovalDecision {
  readonly action: 'approve' | 'deny'
  readonly kind: 'mcp_allow' | 'write_allow' | 'write_deny_expected' | 'unexpected_denied'
}

export declare function decideProv03Approval(
  req: {
    readonly actionDigest: string
    readonly detail?: {
      readonly toolName?: string
      readonly mcpServer?: { readonly name: string; readonly source: string }
    }
  },
  spec: Prov03ApprovalSpec,
): Prov03ApprovalDecision

export interface Prov03InterruptEvidence {
  readonly sendAccepted: boolean
  readonly liveExecutionId: string | null
  readonly interruptReceiptStatus: string
  readonly turnCompletedExecutionId: string | null
  readonly turnCompletedOutcome: string | null
}

export declare function evaluateInterruptEvidence(ev: Prov03InterruptEvidence): boolean
