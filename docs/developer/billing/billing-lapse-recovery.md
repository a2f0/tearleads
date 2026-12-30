# Billing lapse purge and recovery

[Organization](../../glossary/principals.md#organization) billing moves through
`disabled -> deleting -> purged` after its
[entitlement](./revenuecat-billing.md#entitlement) ends and the 30-day grace
period
([`LAPSED_BILLING_PURGE_GRACE_MS`](../../../packages/api/src/billing/organizationBilling.ts))
expires.

- `disabled`: sync writes (including blob multipart staging, which returns
  `402`) are rejected, but read-only [document](../../glossary/content.md#document)
  pulls remain available during the 30-day grace period. An active unpaid
  checkout attempt defers purge claims until the attempt expires. (While sync is
  enabled, open blob multipart stages are capped at 32 per user, returning
  `409` above that limit.)
- `deleting`: the purge worker owns the organization. Every document sync
  request, including a pull, is rejected. The client may clear that
  organization's remote-derived state, but it keeps local
  [Loro history](../../glossary/content.md#loro-update) and attachment bytes.
- `purged`: remote [containers](../../glossary/access.md#container), documents,
  access history, [read-model data](../../sync/organization-read-model-sync.md),
  and [blob](../../glossary/content.md#blob) objects are gone. The retained
  organization, roster, user, and billing rows form a dormant control plane,
  with the [reservations](./billing-purge-recovery.md#reserved-ids) that hold a
  personal organization's freed container and document ids for its owner. The
  old organization is terminal and cannot be reactivated by a late Stripe or
  RevenueCat event.

Purge claims use a lease. A failed database or object-store deletion leaves the
organization in `deleting`; a later
[maintenance pass](./revenuecat-billing.md#billing-maintenance-worker) resumes
it. The worker marks the organization `purged` only after its remote database
state and durable object-deletion work are both complete.

## Client recovery

[`clear_remote_sync_state`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs)
is organization-specific. It clears only that organization's remote identities,
projections, intents, and cursor lanes, then queues the retained local histories
for [republish](./billing-purge-recovery.md). Sync remains blocked while the
server reports `deleting`.

After the old organization reports `purged`, `recoverPurgedOrganization`
provisions a fresh organization id and
[root container](../../glossary/access.md#root-container) in local-only billing
state. It throws
[`PurgedOrganizationRecoveryBillingRequiredError`](../../../packages/client-sdk/src/client/session/sessionRecoveryErrors.ts)
with that id and its root-container id until the host activates sync billing and
the current user has a seat. A retry then rebinds the old local root beneath the
fresh root. The old organization remains the server default until that local
reset commits; a final provisioning replay rechecks sync eligibility and
atomically moves the default pointer. Retained documents are recreated using
their former server document ids as deterministic recovery identities. This lets
multiple devices race safely: the first create wins and the other clients adopt
the same remote document rather than creating duplicates. Only the owner's
devices can make that create: the purge
[reserved](./billing-purge-recovery.md#reserved-ids) each freed id for the
owner, so no other user takes it first.

Before submitting the replacement, the client durably checkpoints its exact
[signed provisioning artifacts](../../principals/container-dek-onboarding.md#registration-flow).
The checkpoint remains until both the local reset and server finalization
commit, so a lost API response, process restart, or interrupted reset retries
the same organization and root ids instead of minting a conflicting generation.

[Split-view](../../security-guarantees/boundaries.md#rollback-and-split-view)
clients use separate Loro peer ids. Their full histories therefore form ordinary
concurrent branches and converge when both reach the recovered remote document.
A reused peer/counter is not treated as ordinary concurrency: equal frontiers with
different full-history identities expose the collision, and conflicting bytes
for one server update id are rejected with a conflict.
