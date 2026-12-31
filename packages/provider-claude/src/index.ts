/**
 * @fleet/provider-claude — DSH (Cordis) plugin entry.
 *
 * W0 scaffold: this plugin activates and registers nothing. Implementation belongs to W2c
 * (R01,R03). Do not report any capability of this package as PASS until real-host evidence exists.
 *
 * Rules (AGENTS.md, docs/architecture.md):
 * - Import Fleet contracts only from '@fleet/api-v1' (and its declared subpaths).
 * - Resolve other Fleet services at runtime through `inject`, never by importing their packages.
 * - Use only documented DSH/Cordis services for the pinned host version.
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'fleet-provider-claude'

export function apply(_ctx: Context): void {
  // Intentionally empty in W0.
}
