# `@tearleads/app-domain`

Headless, React-free domain layer shared by `packages/app` and
`@tearleads/cli`.

## Ownership

`@tearleads/app-domain` holds product domain definitions and workflows that do
not depend on React, DOM components, icon packs, or deployment shells:

- **Document definitions and projectors**: React-free structured document
  schemas, field helpers, SQLite client projections (`document-projectors/`),
  and `APP_DOCUMENT_PROJECTOR_DEFINITIONS`.
- **Continuity dataset and seed primitives**: `./continuity`,
  `./continuity/node`, and `./seed` helpers used by both the in-app seed runner
  and the CLI. Seeding that signs in derived accounts (the roster, members'
  additions, and the read-only collaborator) reaches them through a host's
  `SeedAccountHost`, so the CLI and the browser seed the same way.
- **Passcode domain contract**: `./passcode` constants and field definitions
  shared by KeePass and Matrix Secrets importers.
- **System containers, org roster, and Rust ViewModel bridge**:
  `./provisionedSystemContainers`, `stores/systemContainers`,
  `stores/org-manager/`, and
  [`utils/rustViewModels.ts`](src/utils/rustViewModels.ts) (synchronous
  `@tearleads/core` `tearleads-viewmodels` clients, `VersionedSliceSnapshot`,
  and `RustViewModelSliceHub` keyed by `SliceId`, backing `app-domain` and
  `packages/app` while the 26 document projectors under `document-projectors/`
  stay in parity with
  [`crates/tearleads-engine/src/projectors/`](../core/crates/tearleads-engine/src/projectors/)).

## Boundary Rules

- Never imports `packages/app`, `packages/ui`, `packages/windowing`,
  `packages/api`, deployment targets, React, or icon libraries.
- Enforced by `bun run lint:architecture` (`app-domain-stays-headless` and
  `cli-does-not-depend-on-app`).

## Tests

```sh
bun run --cwd packages/app-domain test
```
