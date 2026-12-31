# Principal-history acceptance

[Principal history](../glossary/principals.md#principal-policy-state) length
imposes no [lifetime version limit](../limits-hard.md#principals) on the API.
The engine reads a history of [at most 16,385
versions](../developer/principals/principal-history-recovery.md#reading-a-history).
Cold verification checks every signed transition, across [bounded HTTP
requests](./principal-history-transport.md).

Signed integrity failures and evidence that is not available refuse the
operation that needs it. Reading a history never authorizes an object by itself.

## Integration coverage

| Requirement | Production behavior and regression |
| --- | --- |
| Revocation beyond 16,384 versions | [`packages/api/test/slow/principalHistoryAvailability.test.ts`](../../packages/api/test/slow/principalHistoryAvailability.test.ts) constructs complete signed group and directory histories through 16,384, commits a compound membership revocation to 16,385, and denies the removed reader. |
| Cold historical access | The same test removes verification hints, restarts the API and creates a fresh SDK database. The surviving member recovers historical document plaintext without another device or a repair write. |
| Bounded HTTP work | A separate loopback proxy enforces 15 seconds through every response body, including mutation requests. Each request must use fewer than 1,024 SQL statements; mutation responses stay below 200 KB and recovery responses below 400 KB for the fixture's fixed policy sizes. |
| Interrupted preparation | The isolated fixture kills the API after its first completed preparation response. Durable progress survives, and the original compound mutation completes once after restart. |
| Uncertain final commit | [`policyCommitOutcome.test.ts`](../../packages/api/src/routes/principals/policyCommitOutcome.test.ts) and [`groupOperationOutcome.test.ts`](../../packages/api/src/routes/organizations/groups/groupOperationOutcome.test.ts) withhold a committed acknowledgement over HTTP, advance the policy, and verify exact receipt replay across compound, organization, creation and deletion operations; client-side crash-recovery journaling is covered by [`admin_policy_journal_tests.rs`](../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_journal_tests.rs). |
| Moving heads and malicious evidence | API-client page tests enforce pinned artifacts and contiguous cursors. SDK and crypto suites reject substituted pages, disconnected histories, forged authority, rollback, equivocation, expired lifetimes and conflicting dependency pins. |
| Bounded runtime consumers | Built-in mutations, sharing, name reads, history views and sync read histories in pages. One that cannot be read refuses the operation. Nothing falls back to a history in one response. |
| Scheduling | Each API process permits two preparation workers per database, one active page per principal, two queued requests per principal and 64 overall. Queue expiry/refusal preserves continuation and does not impose a lifetime history limit. |

The [mutation
journal](../developer/principals/principal-policy-outcomes.md#durable-principal-requests)
requires an explicit signed kind for every route and rejects records without
one.

## Reproduction

[Build the SDK](../developer/client-sdk/public-api.md#package-contract) before
API tests. From [`packages/api`](../../packages/api/), apply the PostgreSQL
migrations in [`packages/api-shared/drizzle/`](../../packages/api-shared/drizzle/)
to a dedicated database and run the acceptance test:

```sh
API_DATABASE=postgres DATABASE_URL=postgres://localhost:5432/<fixture-db> \
  bun run db:migrate
API_DATABASE=postgres DATABASE_URL=postgres://localhost:5432/<fixture-db> \
  PRINCIPAL_HISTORY_ISOLATED_SERVER=1 \
  bun test test/slow/principalHistoryAvailability.test.ts
```

Omit `PRINCIPAL_HISTORY_THROUGH_VERSION` to exercise 16,384 signed
predecessors; a smaller value is a short diagnostic, not boundary acceptance.
The Postgres concurrency lane runs a 64-version isolated case in
[`principalHistoryProcessRecovery.test.ts`](../../packages/api/src/routes/principals/principalHistoryProcessRecovery.test.ts).

The log records wall time, HTTP latency and bytes, SQL statements and isolated
server memory samples. It reports retained heap after explicit GC separately
from sampled RSS and heap peaks. See [measurement
details](principal-history-transport.md#measuring-http-work).

## Concurrent prefix publication

Reading the same history again leaves the saved one as it is, and an older
history never replaces a newer one
([`principal_history_stages.rs`](../../packages/core/crates/tearleads-client/src/repos/principals/principal_history_stages.rs)).
Everything that a read saves goes into one transaction, so a conflicting
[checkpoint](../glossary/sync.md#checkpoint) leaves nothing of it behind
([`admin_policy_history_security_tests.rs`](../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_security_tests.rs)).

If a checkpoint advances while a history is read, the engine [reads it
again](../developer/principals/principal-history-recovery.md#reading-a-history)
and never uses the older result. Conflicting checkpoints and a server
[rollback](../security-guarantees/boundaries.md#rollback-and-split-view) remain
terminal.

## Ordinary workflow cost

Reading a group takes the
[organization's](../glossary/principals.md#organization) policy and Admins as
well, unless the device [holds
them](../developer/principals/principal-history-recovery.md#organizations-and-groups).
A saved history of the exact [head](../glossary/sync.md#head) is used without a
request. The current per-workflow budgets are listed under [current-policy
request
costs](../developer/principals/current-principal-consumers.md#request-costs),
and [warm projection request
cost](principal-history-transport.md#warm-projection-request-cost) says what is
read again.

Saved policies
([`principal_policy.rs`](../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy.rs))
keep their signatures. Sync checks these again before it uses a saved group
policy; other readers [do
not](../developer/principals/principal-history-recovery.md#using-a-saved-history-again).

## Limits of the evidence

These are local HTTP and network-database tests with fixed policy membership,
[grant](../glossary/access.md#grant) cardinality and single-entry size, not measurements
of deployed [Cloudflare infrastructure](../developer/infrastructure.md) or
estimates for arbitrary policy sizes. Fixture generation and thousands of
requests take minutes; the deadline applies separately to each request. A large
individual state remains an indivisible verification step. Preparation budgets
are scheduling targets, not universal memory or latency bounds.

The worker limits apply per API process, not across replicas
([open bounds](../limits-soft.md#open-bounds)). Retained signed
evidence and exact outcome receipts grow with accepted history. Disposable index
nodes and old protection generations have no automatic reclamation. Discovery
reads remain one per pass or workflow operation. Freshness is established at
the start of the pass rather than of each step: a change during a pass is
caught by hint eviction, durable pins, and the server's refusal of a stale
principal-policy reference on every write. Sharing a view across passes would
need a freshness argument that the per-pass read supplies.
