# Sync Coordination Contracts

Active sync scheduling, phase barriers, realtime interest coordination, and
retry backoffs run inside the Rust client engine
([`packages/core/crates/tearleads-engine/src/sync/`](../../../../core/crates/tearleads-engine/src/sync/)).

This directory holds the shared TypeScript contracts and pure helpers surfaced
to hosts and diagnostics:

- [`crdtPeerSeed.ts`](crdtPeerSeed.ts): per-scope peer seed derivation and
  rotation.
- [`downloadHistory.ts`](downloadHistory.ts): per-scope completed download
  history snapshot types.
- [`syncAttention.ts`](syncAttention.ts): closed user-facing sync attention
  categories, refusal codes, and local sync notice types and parsers matching
  `tearleads-client::sync::attention`.
- [`syncTelemetry.ts`](syncTelemetry.ts): lane telemetry snapshot types.
