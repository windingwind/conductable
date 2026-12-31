/** Type declarations for `p0-b-policy.mjs` so strict Vitest TypeScript tests typecheck without `any`. */
export declare const EXPECTED_BUNDLED_CLI_VERSION: string

export declare class ProbeArgumentError extends Error {
  readonly code: 'INVALID'
  constructor(message: string)
}

export declare class ProbeRuntimeError extends Error {
  readonly code: 'FAILED'
  constructor(message: string)
}

export declare function parseScenarioArg(value: unknown): '1' | '2' | '3' | 'all'
export declare function canonicalActionDigest(toolName: string, input: Readonly<Record<string, unknown>>): string
export declare function isPathInsideWorkspace(workspaceRoot: string, candidatePath: unknown): boolean

export interface ScopedApprovalSpec {
  readonly workspaceRoot: string
  readonly allowedWritePath: string
  readonly expectedWriteContent: string
  readonly allowedMcpTool: string
  readonly allowedMcpServer: string
}

export type ApprovalPolicyDecision =
  | { readonly behavior: 'allow' }
  | { readonly behavior: 'deny'; readonly message: string }

export declare function createScopedApprovalPolicy(
  spec: ScopedApprovalSpec,
): (
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  opts?: { readonly mcpServer?: { readonly name: string; readonly source: string } },
) => ApprovalPolicyDecision

export interface DeferredGateSpec {
  readonly sessionId: string
  readonly toolUseId: string
  readonly toolName: string
  readonly actionDigest: string
}

export interface DeferredGateCheck {
  readonly allowed: boolean
  readonly reason: string
}

export interface DeferredApprovalGate {
  evaluatePreToolUse(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    input: Readonly<Record<string, unknown>>,
  ): DeferredGateCheck
  evaluateCanUseTool(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    input: Readonly<Record<string, unknown>>,
  ): DeferredGateCheck
}

export interface InitialDeferSpec {
  readonly workspaceRoot: string
  readonly targetPath: string
  readonly expectedContent: string
}

export interface InitialDeferPolicy {
  readonly expectedDigest: string
  evaluate(
    toolName: string,
    input: Readonly<Record<string, unknown>>,
  ): { readonly decision: 'defer' | 'deny'; readonly reason: string }
}

export declare function createInitialDeferHookPolicy(spec: InitialDeferSpec): InitialDeferPolicy
export declare function createDeferredApprovalGate(expected: DeferredGateSpec): DeferredApprovalGate
export declare function assertAllChecksPassed(label: string, checks: Readonly<Record<string, unknown>>): void
