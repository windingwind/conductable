# ADR-0003: Machine-enforced package boundaries

Status: Accepted.

## Decision
Boundaries from spec pp.10, 12, 14, 16 are enforced by `tests/architecture/boundaries.test.ts`
(see `docs/architecture.md` §Dependency rules) rather than by convention or a lint plugin: manifest
dependency direction, import specifiers, bundle has no code, DSH manifest fields, peer pairs,
`private` until release. The test is part of `pnpm test` and CI.

## Alternatives
dependency-cruiser / eslint-plugin-boundaries: more configuration and another dependency for rules
that fit in one readable test file.

## Consequences
The import scanner is regex-based over `src/`; it covers static/dynamic `import`, `export … from` and
`require`. Computed specifiers are not detected — do not use them for cross-package access.
Relaxing a rule requires owner approval (package boundary change).
