# ADR-0004: Public API v1 drafting and freeze procedure

Status: Proposed. Owner approval: required for the deprecation window and freeze criteria.

## Context
Spec pp.14–17: the contract (DTOs, query/command, registration, events, domain edits, error codes) is
the compatibility promise; internals are free.

## Decision (proposed)
1. `@conductable/api-v1` stays `0.x` while drafting. Each subpath has one owning lane (`docs/lanes/`).
   Contract changes land as separate, small PRs with an API diff (`tsc` `.d.ts` diff of `lib/`).
2. A seam is a **freeze candidate** only after: the three real providers (session) or the real
   consumers (other domains) exercise it; contract tests exist in `tests/contracts`; error codes and
   receipts are covered for negative paths.
3. On freeze: pack the original tarball into `fixtures/legacy-plugins/<seam>-<rc>/` together with a
   third-party example built against it; later RC/final builds are tested against that exact tarball
   (COMP-01..03) without recompiling. Breaking changes before final RC reset the candidate with a
   recorded migration note.
4. Request schemas are strict; response/event readers tolerate unknown optional fields; unknown enum
   values surface as `unknown`. Permission-sensitive inputs are never loosely accepted.
5. Post-1.0 deprecation: ≥ 6 months and two stable minors (whichever is later) — pending owner.
6. A test-only v2 facade under `tests/compat` proves v1 and v2 share registry, authorization and data.
