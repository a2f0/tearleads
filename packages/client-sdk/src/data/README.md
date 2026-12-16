# Client SDK Data Layer

The client SDK delegates local SQLite persistence, Loro CRDT sync, and
cryptographic keying verification to the Rust client engine
([`packages/core/crates/tearleads-engine`](../../../core/crates/tearleads-engine/)).
This `src/data/` layer holds the React-free TypeScript contracts, pure domain
helpers, encrypted blob byte stores, and SQLite availability/observer utilities
that the runtime shell and engine workflows compose.

## Folders

- [`backup/`](backup/) holds streamed `.tbu` backup format constants, header
  inspection, conflict error classes, and progress/summary types.
- [`blobs/`](blobs/) holds OPFS, memory, encrypted, and co-located Rust blob
  byte stores plus thumbnail contracts (`blobs/blobContracts.ts`,
  `blobs/blobThumbnails.ts`).
- [`containers/`](containers/) holds shared container path-depth limit error
  contracts.
- [`documents/`](documents/) holds pure document kinds, projector registry,
  calendar/search projection normalization, edit attribution, env-file parsing,
  and summary/row/attachment types.
- [`keying/`](keying/) and [`keyingProjectionVerification/`](keyingProjectionVerification/)
  hold deterministic UUID derivation and projection cancellation error types.
- [`principals/`](principals/) holds typed principal mutation error/shape
  contracts and initial group policy request builders.
- [`shared/`](shared/) holds layer-neutral primitives (`DomainScope`,
  `SecurityIncidentReporter`, `ListenerSet`, `KeyedQueue`, record readers,
  User Timing helpers, and `@tearleads/core` RPC accessors).
- [`sqlite/`](sqlite/) holds `ExecSql` executor contracts, busy/unavailable
  classification, storage persistence policy helpers, and SQL statement
  observers.
- [`sync/`](sync/) holds peer-seed derivation, download-history snapshots,
  sync-attention refusal taxonomy, and lane telemetry types.
- [`trustedUserIdentity/`](trustedUserIdentity/) holds identity link parsing,
  trust-domain resolution, candidate validation, and admission error contracts.

## Import Surface

`data/` is an internal SDK layer, not a direct cross-package API. Consumers
import public contracts from `@tearleads/client-sdk`,
`@tearleads/client-sdk/engine-workflows`, or `@tearleads/client-sdk/sqlite`.
Every module lives inside a subfolder; `bun run lint:architecture` enforces
layer direction and subsystem surfaces.
