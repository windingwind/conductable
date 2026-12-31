/**
 * @conductable/example-provider (W0 scaffold). Will register through the public v1 facade only, e.g.
 *   export const inject = ['conductableSessionV1']
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'conductable-example-provider'

export function apply(_ctx: Context): void {
  // Intentionally empty in W0.
}
