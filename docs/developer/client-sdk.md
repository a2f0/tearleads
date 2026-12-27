# Client SDK

`@tearleads/client-sdk` owns SQLite, keys, blobs, and React-free workflows.
Hosts adapt platform behavior into the SDK rather than duplicate its setup. For
protocol-level sync internals, see [`docs/sync/`](../sync/README.md).

## Core reference

- [Setup](./client-sdk/setup.md)
  - [Quick Start](./client-sdk/setup.md#quick-start)
  - [Host Contract](./client-sdk/setup.md#host-contract)
- [Configuration](./client-sdk/configuration.md)
  - [Advanced Configuration](./client-sdk/configuration/services.md#advanced-configuration)
  - [Constructor Options](./client-sdk/configuration/options-and-runtime.md#constructor-options)
- [Local keyring](./client-sdk/local-keyring.md)
- [Public API](./client-sdk/public-api.md)
  - [Public API Entry Points](./client-sdk/public-api.md#public-api-entry-points)
  - [Package Contract](./client-sdk/public-api.md#package-contract)
- [Document history](./client-sdk/document-history.md)
- [Runtime behavior](./client-sdk/runtime-behavior.md)
  - [Sign-in lifetime](./client-sdk/runtime-behavior.md#sign-in-lifetime)
  - [Request scope](./client-sdk/runtime-behavior.md#request-scope)
  - [Document persistence notifications](./client-sdk/runtime-behavior.md#document-persistence-notifications)
  - [Organization policy history](./client-sdk/runtime-behavior.md#organization-policy-history)
  - [Retained folder recovery](./client-sdk/runtime-behavior.md#retained-folder-recovery)
  - [Durable principal-history recovery](./client-sdk/runtime-behavior.md#durable-principal-history-recovery)
  - [API Request Counts](./client-sdk/runtime-behavior.md#api-request-counts)
  - [Explorer hydration and pending downloads](./client-sdk/runtime-behavior.md#explorer-hydration-and-pending-downloads)
  - [Runtime restart](./client-sdk/runtime-behavior.md#runtime-restart)

## Hosting and storage

- [Initializing the client SDK](./client-sdk/sdk-initialization.md): database
  bootstrap, SDK configuration, and identity creation or restore.
- [SQLite setup for SDK hosts](./client-sdk/sqlite-setup.md): worker assets,
  cipher keys, OPFS persistence, and host database ownership.
- [Co-located browser Rust engine worker](./client-sdk/co-located-engine-worker.md):
  browser Dedicated Worker runtime co-locating `tearleads_engine_wasm.wasm`,
  `sqlite3.wasm`, `TLB2` dual-pack OPFS blobs, and multi-tab leader election.
- [Hosting browser SDK clients](./client-sdk/sdk-hosting.md): CORS, API base
  URLs, and browser deployment considerations.
- [Custom document persistence](./client-sdk/custom-document-persistence.md):
  persistence invariants enforced by the Rust
  [`tearleads-client`](../../packages/core/crates/tearleads-client/src/repos/documents.rs)
  repositories and document store.

## Documents, views, and architecture

- [Choosing a document creation API](./client-sdk/document-creation.md):
  selecting between `documents.open()`, workflows, and direct persistence.
- [Device-first reads and writes](./client-sdk/device-first.md):
  `tearleads.deviceFirst` scheduling and background reconciliation.
- [Device-first document links](./client-sdk/document-links.md): linking and
  unlinking documents across containers through `linkDocumentToContainer`.
- [Attachment thumbnails](./client-sdk/thumbnails.md): the local thumbnail
  cache, its renderer contract, and the setting that controls drawing.
- [Container views](./client-sdk/container-views.md): primary documents,
  reusable Explorer renderers, and list fallback.
- [Durable user identity trust](./client-sdk/trusted-user-identity.md): pinned
  identity bundles and trust domains.
- [Client SDK seams](./client-sdk/client-sdk-seams.md): ports, adapters,
  composition roots, scoped singletons, and test tiers.
