# Document priming after root verification

[`RootDocumentPriming.tla`](./RootDocumentPriming.tla) covers a scheduling race
created by signed destination checks: a pending document create can run before
its root's remote proof finishes. That pass defers the create; the
first durable remote acknowledgement must schedule another document pass.

| Model action or predicate | Production seam |
| --- | --- |
| `Prime` / `DocumentsWaitForRemoteRoot` | [`select_local_document_create`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) defers local document creation while the container has no server creation timestamp |
| `AcknowledgeRoot` / `ReprimeAfterRemoteAcknowledgment` | [`on_parent_lane_completed`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) and [`enqueue_parent_lane_outcome_followups`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_parent_lane_finish.rs) wake the local-intents lane after the first durable remote acknowledgement |
| `FailAcknowledgement` / `AcknowledgeOnlyOnSuccess` / `RemoteRootIsAcknowledged` | a failed or refused acknowledgement leaves the container without a server creation timestamp in `select_local_document_create`, so the root stays local until a retry succeeds |
| `DeferredDocumentsAreScheduled` / `DocumentEventuallySyncs` | `on_parent_lane_completed` calls [`request_local_intents_replay`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs) and [`enqueue_durable_outbound_syncs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) schedules pending local documents for sync |

An acknowledgement attempt may fail or be refused any number of times; only a
successful one marks the root remote (`RemoteRootIsAcknowledged`), and with the
retry fair the document still syncs. `AcknowledgeOnlyOnSuccess = FALSE` treats
a failed attempt as the acknowledgement, and the device releases documents into
a root the server does not hold. The model assumes a valid root proof
eventually arrives and the scheduled document pass runs fairly. It abstracts
document contents and subsequent container mutations. The negative control
removes the priming notification and strands a document whose first pass ran
before acknowledgement.
Separate automated controls require both `DeferredDocumentsAreScheduled` and
`DocumentEventuallySyncs` to fail, so the safety check cannot mask a vacuous
eventual-sync property. The app regression pauses the real signed root
projection until the first document-priming pass has finished, then requires the
local document to sync.
