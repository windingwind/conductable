import { describe, expect, it } from 'vitest'
import {
  validateConductorBindingDescriptor,
  validateRemoveConductorBindingInput,
  validateSetConductorEnabledInput,
  validateUpsertConductorBindingInput,
} from './validation.js'

describe('@conductable/api-v1/conductor validators', () => {
  it('accepts a valid JSON-serializable ConductorBindingDescriptorV1 and rejects live handles or secrets', () => {
    const valid = {
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
      endpointRef: 'dsh:local:lead',
      sessionId: 'sess_v1_abc',
      adopt: true,
      title: 'Lead Conductor',
      scopeId: 's_proj',
    }
    expect(validateConductorBindingDescriptor(valid).ok).toBe(true)

    // Rejects live BoundClientV1 handle or secret fields
    const withLiveClient = { ...valid, client: { check: () => ({ ok: true }) } }
    const resClient = validateConductorBindingDescriptor(withLiveClient)
    expect(resClient.ok).toBe(false)
    if (!resClient.ok) expect(resClient.error.code).toBe('INVALID')

    const withSecret = { ...valid, secret: 'top-secret' }
    const resSecret = validateConductorBindingDescriptor(withSecret)
    expect(resSecret.ok).toBe(false)
    if (!resSecret.ok) expect(resSecret.error.code).toBe('INVALID')

    // adopt: true without sessionId is invalid
    const adoptNoSession = validateConductorBindingDescriptor({
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
      adopt: true,
    })
    expect(adoptNoSession.ok).toBe(false)
  })

  it('validates setEnabled, upsertBinding, and removeBinding strictly and rejects caller fields', () => {
    expect(
      validateSetConductorEnabledInput({ requestId: 'req_1', enabled: false, expectedRevision: 2 }).ok,
    ).toBe(true)
    expect(
      validateSetConductorEnabledInput({ requestId: 'req_1', enabled: true, caller: 'p_x' }).ok,
    ).toBe(false)

    expect(
      validateUpsertConductorBindingInput({
        requestId: 'req_2',
        binding: { participantId: 'p_lead', providerInstanceId: 'dsh:local' },
      }).ok,
    ).toBe(true)
    expect(
      validateUpsertConductorBindingInput({
        requestId: 'req_2',
        binding: { participantId: 'p_lead', providerInstanceId: 'dsh:local' },
        actor: 'p_admin',
      }).ok,
    ).toBe(false)

    expect(
      validateRemoveConductorBindingInput({
        requestId: 'req_3',
        participantId: 'p_lead',
        expectedRevision: 3,
      }).ok,
    ).toBe(true)
    expect(
      validateRemoveConductorBindingInput({
        requestId: 'req_3',
        participantId: '',
      }).ok,
    ).toBe(false)
  })
})
