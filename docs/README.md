# Documentation

Design references at the root describe the protocol, architecture, and
guarantees; deeper protocol specs live under [`sync/`](sync/README.md) and
[`principals/`](principals/README.md), and developer guides live under
[`developer/`](developer/README.md). The [glossary](glossary.md) defines shared
terms.

## Orientation

- [Glossary](glossary.md): shared protocol terms.
- [Subsystems](subsystems.md): named slices of the codebase and their seams.
- [Security guarantees](security-guarantees.md): the invariants the protocol
  enforces and their stated limits.
- [Hard limits](limits-hard.md): every enforced bound and what happens beyond it.
- [Soft limits](limits-soft.md): bounds that browsers, devices, and hosting
  services set, which the protocol does not enforce.

## Architecture

- [API architecture](api-architecture.md): protocol planes, HTTP surface, and
  code layers; see also [`developer/api/`](developer/api/README.md) for
  [persistence](developer/api/api-persistence.md) and
  [primary-only reads](developer/api/primary-only-reads.md).
- [Access plane](access-plane.md): signed
  [access events](./glossary/access.md#access-event), manifests, and
  [effective access](./glossary/access.md#effective-access).
- [Client SDK](developer/client-sdk.md): the SDK's public API and runtime,
  including
  [initialization](developer/client-sdk/sdk-initialization.md),
  [SQLite setup](developer/client-sdk/sqlite-setup.md),
  [choosing a document creation API](developer/client-sdk/document-creation.md),
  [container views](developer/client-sdk/container-views.md), and
  [client SDK seams](developer/client-sdk/client-sdk-seams.md).
- [Backup and restore](backup-and-restore.md): exporting, reading, and restoring
  a local device backup.
- [Architecture vocabulary](developer/architecture-vocabulary.md): lanes,
  layers, planes, facades, and overloaded nouns.
- [UI design system](ui-design-system.md): app chrome conventions.

## Keying, identity, and principals

- [Keying design](keying-design.md):
  [access manifests](./glossary/access.md#access-manifest) and the
  [container KEK](./glossary/keys.md#container-kek) hierarchy; see also
  [how re-keying works](re-keying.md).
- [Cipher suites](cipher-suites.md): cryptographic primitives and where they
  apply.
- [Principals and policy history](principals/README.md):
  [keying onboarding](principals/container-dek-onboarding.md) (plus the
  [registration artifact batch](developer/api/registration-artifact-batch.md)
  benchmark), [organization memberships](principals/organization-memberships.md),
  [historical policy evidence](principals/projection-policy-evidence.md),
  [history acceptance](principals/principal-history-acceptance.md),
  [incremental verification](principals/principal-history-pages.md), and
  [history transport](principals/principal-history-transport.md).
- [Durable user identity trust](developer/client-sdk/trusted-user-identity.md).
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
  [rotation baselines](sync/document-rotation-baselines.md),
  [the baseline writer](sync/rotation-baseline-writer.md),
  [rekey and write history](sync/document-rekey-and-audit-history.md),
  [raw history recovery](sync/raw-document-history-recovery.md),
  [rotation deaths](sync/rotation-deaths.md),
  [purge verification](sync/document-purge-verification.md),
  [attachment retention](sync/attachment-retention.md),
  [client sync ordering](sync/client-sync-ordering.md),
  [document listing coverage](sync/document-listing-coverage.md),
  [sync edge cases](sync/edge-cases.md),
  [orphan and container recovery](sync/orphan-and-container-recovery.md),
  [interruption safety](sync/interruption-safety.md),
  [organization read-model sync](sync/organization-read-model-sync.md), and
  [request budgets](sync/request-budgets.md).
- [Client SDK document and hosting guides](developer/client-sdk.md):
  [device-first reads and writes](developer/client-sdk/device-first.md),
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

## Operations

- [Infrastructure and deployment](developer/infrastructure.md).
- [Operations and diagnostics](developer/operations/README.md):
  [environment reset](developer/operations/greenfield-reset.md),
  [soft-reset drift](developer/operations/soft-reset-drift.md),
  [reset releases](developer/operations/greenfield-reset-releases.md),
  [root operator API](developer/operations/root-operator-api.md),
  [private error diagnostics](developer/operations/sentry.md),
  [API error diagnostics](developer/operations/api-sentry.md), and
  [hosted click analytics](developer/operations/click-tracking.md).

## Repository workflow

- [Developer documentation](developer/README.md):
  [verification](developer/verification.md),
  [static analysis](developer/static-analysis.md), and
  [CI and merge requirements](developer/ci-merge-gate.md).
- [Dependency maintenance](dependency-upgrades.md) and
  [dependency audit policy](developer/audits/dependency-audit.md).
- [Audits and evaluations](developer/audits/README.md):
  [test optimization findings](developer/audits/test-optimization.md),
  [combined efficiency audits](developer/audits/combined-efficiency-audits.md),
  [audit usage receipts](developer/audits/audit-usage-receipts.md),
  [local Scope evaluations](developer/audits/scope.md), and
  [discoverability pilot findings](developer/audits/scope-baseline.md).
- [Multi-party keying scenarios](../packages/bob-and-alice/README.md): real
  SDK clients against the real API, checked against a reference access model.
- [Formal models](../formal/README.md) and the
  [script index](../scripts/README.md).
