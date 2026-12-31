/**
 * @conductable/example-policy (W0 scaffold). Will register through the public v1 facade only, e.g.
 *   export const inject = ['conductableOrganizationV1']
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'conductable-example-policy'

export function apply(_ctx: Context): void {
  // Intentionally empty in W0.
}
