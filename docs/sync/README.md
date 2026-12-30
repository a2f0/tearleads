# Sync and Document Replication

Deep-dive specifications for Loro document replication, content-key rotation,
conflict integrity, and client sync convergence. For high-level orientation,
start with the [protocol specification](../protocol-specification.md),
[how re-keying works](../re-keying.md),
[attribution and Loro updates](../attribution-and-loro-updates.md),
[hard](../limits-hard.md) and [soft](../limits-soft.md) limits, and the
[sync glossary](../glossary/sync.md).

## Loro updates and conflict integrity

- [Loro E2EE sync protocol](loro-e2ee-sync-protocol.md): wire boundary, update
  envelopes, and version-vector filtering.
- [Advisory op spans](advisory-op-spans.md): declared spans, void updates, Loro
  runtime failures, and the processed cursor.
- [Peer ownership](peer-ownership.md): peer-extension authorization,
  dependencies, rebasing, billing-purge recovery, and preemption notices.

## Document rotation, rekey, and lifecycle

- [Document link and sync protocol](document-link-and-sync-protocol.md):
  link-set manifests and container-derived document access.
- [Document rekey, content-key rotation, and write history](document-rekey-and-audit-history.md):
  content-key rotation via sealed DEK keyrings, offline merges, and signed
  write headers.
- [Document purge verification](document-purge-verification.md): signed
  terminal purge events and verification rules.
- [Attachment retention](attachment-retention.md): blob lifecycle and retention
  semantics under the [access plane](../access-plane.md).

## Client sync ordering, convergence, and budgets

- [Client sync ordering](client-sync-ordering.md): lane scheduling, phases, and
  remote pull eligibility in `@tearleads/client-sdk`.
- [Rust sync engine and simulator](rust-sync-engine-and-simulator.md):
  `tearleads-engine`'s 3-phase `SyncEngine`, step-driven `WasmSyncRuntime`, and
  `tearleads-sim` deterministic adversarial simulation.
- [Document listing coverage](document-listing-coverage.md): discovering remote
  edits after restart or reconnect without per-document probes.
- [Edge cases](edge-cases.md): expected failure outcomes and
  write-queue statuses.
- [Orphan and container recovery](orphan-and-container-recovery.md): Explorer
  Recovery, container tombstone fences, dormant metadata retention, and deletion
  teardown guards.
- [Interruption safety](interruption-safety.md): crash and
  interruption recovery across multi-request sync flows.
- [Organization read-model sync](organization-read-model-sync.md): cursor-fed
  organization administration projections and authority boundaries.
- [Request budgets](request-budgets.md): pinned HTTP request and byte ceilings
  for end-to-end app workflows.

## Related references

- [Formal document-sync models](../../formal/tla/document-sync/README.md)
- [Client SDK runtime behavior](../developer/client-sdk/runtime-behavior.md)
- [API request cost](../developer/api/api-request-cost.md) and
  [realtime hint privacy](../developer/api/realtime-hints.md)
