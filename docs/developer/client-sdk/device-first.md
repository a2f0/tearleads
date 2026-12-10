# Device-First Reads, Writes & Background Reconciliation

The `tearleads.deviceFirst` facade
([`client/deviceFirst/`](../../../packages/client-sdk/src/client/deviceFirst/))
provides one device-first scope for reads, writes, and reconciliation. The
[container](../../glossary/access.md#container) tree and active container's
[document](../../glossary/content.md#document) list render synchronously from
local encrypted SQLite (OPFS in browsers, Capacitor builds without a linked
mobile native library, and Electrobun fallback builds; native Rust
`SQLite3MultipleCiphers` on Electrobun desktop with `libtearleads_native`,
Capacitor builds linking the native library, and CLI), ordinary container writes
commit locally and queue durable sync, and remote reconciliation patches the
same state in the background.

Its public handle joins three parts in `client-sdk`:

- **[`ContainerContentsStore`](../../../packages/client-sdk/src/stores/container-contents/types.ts)**
  ([`stores/container-contents/`](../../../packages/client-sdk/src/stores/container-contents/)):
  the shared locally durable tree and ordinary container mutation path.
- **Layer A — [`LocalProjectionStore`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.ts)**
  ([`stores/local-projection/`](../../../packages/client-sdk/src/stores/local-projection/)):
  the device-first, synchronously-readable view of a domain scope.
- **Layer B — [`ReconciliationService`](../../../packages/client-sdk/src/sync/reconciliation/serviceTypes.ts)**
  ([`sync/reconciliation/`](../../../packages/client-sdk/src/sync/reconciliation/)):
  the sole owner of remote I/O, draining a priority queue over
  [`DomainSyncCoordinator`](../../../packages/client-sdk/src/data/sync/syncCoordinator.ts)
  [lanes](../../sync/client-sync-ordering.md).

[`DeviceFirstProvider`](../../../packages/app/src/stores/device-first/DeviceFirstProvider.tsx)
shares all three with the app; mini-apps neither reopen
the tree nor drive discovery from render effects.

## Device-first invariant

`ready` is a pure function of **local hydration** — never of auth, network, or
remote sync. First paint renders the full container tree and the active
container's document list from the local encrypted SQLite projection. Auth-gain,
online-regain, and [WS events](../api/realtime-hints.md) are *reconcile-in-place*
signals, not resets: they patch the already-visible list with fresh data instead
of blanking and re-fetching it.

Local reads are network-free.
[`workflows/container-contents/documentQueries/`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/)
([`listContainerItemWindow`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/index.ts),
`loadDocumentSummary`,
`listContainerDocumentSidebarWindow`) reads purely from SQLite, and the
projection it reads is authoritative for first paint.

Ordinary container topology/metadata writes resolve after local persistence and
durable queueing; document-store edits follow the same rule. Operations that
need remote authority — sharing, purging, remote-container deletion, and an
explicitly synchronous system-container probe — await the network.

Nullable container windows and `hasOrphanedDocuments` expose and gate orphan
recovery without replacing empty-tree state.

See [offline contract and
coverage](./device-first/app-consumption.md#offline-contract-and-coverage) for
the
invariants each seam keeps and the tests that enforce them.

## Contents

- [Architecture](./device-first/architecture.md)
  - [Design: two layers in `client-sdk`](./device-first/architecture.md#design-two-layers-in-client-sdk)
  - [Layer A — `LocalProjectionStore`](./device-first/architecture.md#layer-a--localprojectionstore)
  - [Layer B — `ReconciliationService`](./device-first/architecture.md#layer-b--reconciliationservice)
  - [Public SDK surface](./device-first/architecture.md#public-sdk-surface)
- [App consumption and contracts](./device-first/app-consumption.md)
  - [App-side consumption](./device-first/app-consumption.md#app-side-consumption-packagesapp)
  - [Why first paint is device-first (trace)](./device-first/app-consumption.md#why-first-paint-is-device-first-trace)
  - [Scope boundaries](./device-first/app-consumption.md#scope-boundaries)
  - [Offline contract and coverage](./device-first/app-consumption.md#offline-contract-and-coverage)
  - [Privacy-safe reconciliation diagnostics](./device-first/app-consumption.md#privacy-safe-reconciliation-diagnostics)
