/**
 * @fleet/example-policy (W0 scaffold). Will register through the public v1 facade only, e.g.
 *   export const inject = ['fleetOrganizationV1']
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'fleet-example-policy'

export function apply(_ctx: Context): void {
  // Intentionally empty in W0.
}
