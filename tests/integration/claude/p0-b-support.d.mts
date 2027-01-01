/** Type declarations for `p0-b-support.mjs` so strict Vitest TypeScript tests typecheck without `any`. */
export declare function prepareProbeEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined>
export declare function redactValue<T>(value: T, extraPaths?: readonly string[]): T
export declare function summarizeMessage(msg: Readonly<Record<string, unknown>>): Record<string, unknown>
