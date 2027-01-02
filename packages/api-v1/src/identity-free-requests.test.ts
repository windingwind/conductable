import { describe, expect, it } from 'vitest'
import type { ConductorCommandsV1, ConductorQueriesV1 } from './conductor/index.js'
import type { CoordinationCommandsV1, CoordinationQueriesV1 } from './coordination/index.js'
import type { AckRequestV1, DeliveryQueryV1, InboxPageQueryV1, ReplyRequestV1, SendRequestV1 } from './messaging/index.js'
import type { AuthorityQueryV1, BindEndpointInputV1, CommitInputV1, RevokeInputV1 } from './organization/index.js'
import type { SessionClientCommandsV1, SessionClientQueriesV1 } from './session/index.js'

// ADR-0007 §1-2, §8: no request names its caller, and hop/causation accounting is host-derived.
// These are compile-time checks: a reintroduced field turns `true` into a type error.
type IdentityField = 'caller' | 'sender' | 'reader' | 'from' | 'actor' | 'owner' | 'requester' | 'author' | 'hopCount' | 'causationId'
// Distributes over union members: `keyof (A | B)` would only see keys shared by every member.
type MemberIdentityFree<T> = T extends unknown ? (Extract<keyof T, IdentityField> extends never ? true : false) : never
type IdentityFree<T> = false extends MemberIdentityFree<T> ? false : true
type InputsOf<T> = { [K in keyof T]: T[K] extends { readonly input: infer I } ? I : never }[keyof T]

// Self-check: a field present on only one union member is still caught.
const detectsSingleMember: false = false satisfies IdentityFree<{ a: 1 } | { a: 1; hopCount: 1 }>

const checks: readonly true[] = [
  true satisfies IdentityFree<SendRequestV1>,
  true satisfies IdentityFree<ReplyRequestV1>,
  true satisfies IdentityFree<AckRequestV1>,
  true satisfies IdentityFree<InboxPageQueryV1>,
  true satisfies IdentityFree<DeliveryQueryV1>,
  true satisfies IdentityFree<CommitInputV1>,
  true satisfies IdentityFree<BindEndpointInputV1>,
  true satisfies IdentityFree<RevokeInputV1>,
  true satisfies IdentityFree<AuthorityQueryV1>,
  true satisfies IdentityFree<InputsOf<SessionClientCommandsV1>>,
  true satisfies IdentityFree<InputsOf<SessionClientQueriesV1>>,
  true satisfies IdentityFree<InputsOf<CoordinationCommandsV1>>,
  true satisfies IdentityFree<InputsOf<CoordinationQueriesV1>>,
  true satisfies IdentityFree<InputsOf<ConductorCommandsV1>>,
  true satisfies IdentityFree<InputsOf<ConductorQueriesV1>>,
]

describe('bound-client request types', () => {
  it('carry no caller, sender, reader, hop or causation fields', () => {
    expect(checks.every(Boolean)).toBe(true)
    expect(detectsSingleMember).toBe(false)
  })
})
