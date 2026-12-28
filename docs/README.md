# Documentation

Design references at the root describe the protocol, architecture, storage, and
guarantees; deeper protocol specs live under [`sync/`](sync/README.md) and
[`principals/`](principals/README.md), developer and operational guides live
under [`developer/`](developer/README.md), and executable models and proofs live
under [`formal/`](../formal/README.md). The [glossary](glossary.md) defines
shared terms.

## Orientation

- [Glossary](glossary.md): shared protocol terms.
- [Subsystems](subsystems.md): named slices of the codebase and their seams.
- [Architecture vocabulary](developer/architecture-vocabulary.md): lanes,
  layers, planes, facades, and overloaded nouns.
- [Security guarantees](security-guarantees.md): the invariants the protocol
  enforces and their stated limits.
- [Hard limits](limits-hard.md): every enforced bound and what happens beyond it.
- [Soft limits](limits-soft.md): bounds that browsers, devices, and hosting
  services set, which the protocol does not enforce.

## Architecture, storage, and runtimes

- [API architecture](api-architecture.md): protocol planes, HTTP surface, and
  code layers; see also [`developer/api/`](developer/api/README.md) for
  [persistence](developer/api/api-persistence.md) and
  [primary-only reads](developer/api/primary-only-reads.md).
- [Access plane](access-plane.md): signed
  [access events](./glossary/access.md#access-event), manifests, and
  [effective access](./glossary/access.md#effective-access).
- [Permissions](permissions.md): container access grants (`read`, `write`,
  `admin`), organization roles (`Admins`, `Members`), key-custody tiers, and
  root operator permissions.
- [Rust core architecture](developer/rust-architecture.md): the multi-crate Rust
  workspace, WASM and native host topologies, and TS-to-Rust bridge singletons;
  see also [Rust, WASM, and Protobuf standards](developer/rust-standards.md),
  [Core host runtime & binary ABI contract](developer/core-host-runtime-contract.md),
  and [`packages/core/README.md`](../packages/core/README.md).
- [Client SDK](developer/client-sdk.md): the SDK's public API and runtime,
  including
  [initialization](developer/client-sdk/sdk-initialization.md),
  [SQLite setup](developer/client-sdk/sqlite-setup.md),
  [co-located browser engine worker](developer/client-sdk/co-located-engine-worker.md),
  [choosing a document creation API](developer/client-sdk/document-creation.md),
  [container views](developer/client-sdk/container-views.md), and
  [client SDK seams](developer/client-sdk/client-sdk-seams.md).
- [Storage layout](storage-layout.md): local encrypted SQLite, OPFS/native/CLI
  blob layouts, and R2 object formats.
- [Backup and restore](backup-and-restore.md): exporting, reading, and restoring
  a local `.tbu` backup.
- [Headless domain and native Rust CLI](../packages/app-domain/README.md):
  shared document definitions and projections (`@tearleads/app-domain`) and the
  standalone native Rust
  [`tearleads-cli`](../packages/core/crates/tearleads-cli/README.md).
- [UI design system](ui-design-system.md): app chrome conventions.

## Keying, identity, devices, and principals

- [Keying design](keying-design.md):
  [access manifests](./glossary/access.md#access-manifest) and the
  [container KEK](./glossary/keys.md#container-kek) hierarchy; see also
  [how re-keying works](re-keying.md).
- [Cipher suites](cipher-suites.md): cryptographic primitives and where they
  apply.
- [User device chains and pairing](developer/user-device-state.md): the signed
  per-user device chain,
  [public-key device pairing](developer/user-device-pairing.md), and
  [sealed device descriptors](developer/user-device-descriptors.md).
- [Durable user identity trust](developer/client-sdk/trusted-user-identity.md).
- [Principals and policy history](principals/README.md):
  [keying onboarding](principals/container-dek-onboarding.md) (plus the
  [registration artifact batch](developer/api/registration-artifact-batch.md)
  benchmark), [organization memberships](principals/organization-memberships.md),
  [historical policy evidence](principals/projection-policy-evidence.md),
  [history acceptance](principals/principal-history-acceptance.md),
  [incremental verification](principals/principal-history-pages.md), and
  [history transport](principals/principal-history-transport.md).
- [Principal-policy implementation guides](developer/principals/README.md):
  [durable recovery](developer/principals/principal-history-recovery.md),
  [cache retention](developer/principals/principal-history-cache.md),
  [key envelope candidates](developer/principals/principal-key-envelope-candidates.md),
  [directory bindings](developer/principals/principal-directory-bindings.md),
  [current-policy consumers](developer/principals/current-principal-consumers.md),
  [mutations](developer/principals/principal-current-mutations.md),
  [sharing](developer/principals/principal-current-sharing.md), and
  [commit outcomes](developer/principals/principal-policy-outcomes.md).

## Documents and sync

- [Protocol specification](protocol-specification.md): messages, proofs, and
  validation rules.
- [Attribution and Loro updates](attribution-and-loro-updates.md): upload
  attribution, blame, and history stops.
- [Sync and document replication](sync/README.md): deep-dive specs for
  [Loro E2EE sync](sync/loro-e2ee-sync-protocol.md),
  [advisory op spans](sync/advisory-op-spans.md),
  [peer ownership](sync/peer-ownership.md),
  [document link and sync](sync/document-link-and-sync-protocol.md),
  [rekey and write history](sync/document-rekey-and-audit-history.md),
  [purge verification](sync/document-purge-verification.md),
  [attachment retention](sync/attachment-retention.md),
  [client sync ordering](sync/client-sync-ordering.md),
  [Rust sync engine and simulator](sync/rust-sync-engine-and-simulator.md),
  [document listing coverage](sync/document-listing-coverage.md),
  [sync edge cases](sync/edge-cases.md),
  [orphan and container recovery](sync/orphan-and-container-recovery.md),
  [interruption safety](sync/interruption-safety.md),
  [organization read-model sync](sync/organization-read-model-sync.md), and
  [request budgets](sync/request-budgets.md).
- [Client SDK document and hosting guides](developer/client-sdk.md):
  [device-first reads and writes](developer/client-sdk/device-first.md),
  [document history](developer/client-sdk/document-history.md),
  [document links](developer/client-sdk/document-links.md),
  [custom document persistence](developer/client-sdk/custom-document-persistence.md),
  and [hosting browser SDK clients](developer/client-sdk/sdk-hosting.md).
- [API implementation guides](developer/api/README.md):
  [realtime hint privacy](developer/api/realtime-hints.md),
  [API request cost](developer/api/api-request-cost.md), and
  [API network failures](developer/api/api-network-failures.md).

## Billing

- [Billing implementation guides](developer/billing/README.md):
  [RevenueCat billing](developer/billing/revenuecat-billing.md),
  [native stores](developer/billing/revenuecat-native-stores.md),
  [changing plans](developer/billing/billing-plan-changes.md),
  [Stripe checkout client](developer/billing/stripe-checkout-client.md),
  [payment provider MCP and CLI operations](developer/billing/payment-provider-mcp.md),
  [billing history](developer/billing/billing-history.md),
  [lapse purge and recovery](developer/billing/billing-lapse-recovery.md), and
  [purge recovery](developer/billing/billing-purge-recovery.md).

## Operations and diagnostics

- [Infrastructure and deployment](developer/infrastructure.md).
- [Operations and diagnostics](developer/operations/README.md):
  [disaster recovery](developer/operations/disaster-recovery.md),
  [environment reset](developer/operations/greenfield-reset.md),
  [soft-reset drift](developer/operations/soft-reset-drift.md),
  [reset releases](developer/operations/greenfield-reset-releases.md),
  [telemetry](developer/operations/telemetry.md),
  [root operator API](developer/operations/root-operator-api.md),
  [private error diagnostics](developer/operations/sentry.md),
  [API error diagnostics](developer/operations/api-sentry.md),
  [error text privacy](developer/operations/error-privacy.md), and
  [hosted click analytics](developer/operations/click-tracking.md).

## Verification and repository workflow

- [Developer documentation](developer/README.md):
  [verification](developer/verification.md),
  [static analysis](developer/static-analysis.md), and
  [CI and merge requirements](developer/ci-merge-gate.md).
- [Formal verification](../formal/README.md):
  [TLA+ models](../formal/tla/README.md),
  [Lean 4 proofs](../formal/lean/README.md), and
  [verification gates](../formal/verification-gates.md).
- [Multi-party keying scenarios](../packages/bob-and-alice/README.md): real
  SDK clients against the real API, checked against a reference access model.
- [Fault and restore scenarios](../packages/chaos-monkey/README.md): the same
  clients after the API's database is restored or tampered with.
- [Dependency maintenance](dependency-upgrades.md) and
  [dependency audit policy](developer/audits/dependency-audit.md).
- [Audits](developer/audits/README.md):
  [what the engine cutover lost](developer/audits/engine-cutover-gaps.md),
  [engine functions that nothing calls](developer/audits/engine-uncalled-functions.md),
  [page WASM callers](developer/audits/page-wasm-callers.md),
  [sign-in workflows](developer/audits/sign-in-workflows.md),
  [test optimization findings](developer/audits/test-optimization.md),
  [Bob and Alice coverage map](developer/audits/bob-and-alice-coverage.md),
  [combined efficiency audits](developer/audits/combined-efficiency-audits.md),
  and [audit usage receipts](developer/audits/audit-usage-receipts.md).
- [Script index](../scripts/README.md).
- [Marketing video production](marketing/README.md): timecoded video scripts and
  automated Playwright capture workflow.
- [Diagram conventions](diagrams/README.md) for the SVGs these documents
  embed.
