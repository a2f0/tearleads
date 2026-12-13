# `@tearleads/app-domain`

Headless, React-free domain layer below `packages/app`.

## Ownership

`@tearleads/app-domain` holds product domain definitions and workflows that do
not depend on React, DOM components, icon packs, or deployment shells:

- **Document definitions and projectors**: React-free structured document
  schemas, field helpers, SQLite client projections (`document-projectors/`),
  and `APP_DOCUMENT_PROJECTOR_DEFINITIONS`.
- **Continuity dataset and seed primitives**: `./continuity`,
  `./continuity/node`, and `./seed` helpers used by the in-app seed runner and
  test harnesses (parallel to the native Rust seed implementation in
  `tearleads-engine`). Seeding that signs in derived accounts (the roster,
  members' additions, and the read-only collaborator) reaches them through a
  host's `SeedAccountHost`.
- **Passcode domain contract**: `./passcode` constants and field definitions
  used by in-app passcode workflows and mirrored by the native Rust `tearleads`
  CLI KeePass and Matrix Secrets importers.
- **System containers, org roster, and Rust ViewModel bridge**:
  `./provisionedSystemContainers`, `stores/systemContainers`,
  `stores/org-manager/`, and
  [`utils/rustViewModels.ts`](src/utils/rustViewModels.ts) (synchronous
  `@tearleads/core` `tearleads-viewmodels` clients backing `app-domain` and
  `packages/app` while live SQLite-backed slices flow through `EngineClient`,
  and the 26 document projectors under `document-projectors/` stay in parity
  with
  [`crates/tearleads-engine/src/projectors/`](../core/crates/tearleads-engine/src/projectors/)).

## Boundary Rules

- Never imports `packages/app`, `packages/ui`, `packages/windowing`,
  `packages/api`, deployment targets, React, or icon libraries.
- Enforced by `bun run lint:architecture` (`app-domain-stays-headless`).

## Tests

```sh
bun run --cwd packages/app-domain test
```
