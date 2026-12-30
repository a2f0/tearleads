# Subtree purge scope

[`SubtreePurgeScope.tla`](./SubtreePurgeScope.tla) models subtree purge, where
unsigned listing edges may select candidates outside a user-selected subtree.
The bounded model separates that listing from authenticated ancestry, the path
signed into a document purge or unlink, and the path at the server commit.

| Model action or predicate | Production seam |
| --- | --- |
| `CheckCandidate` | [`collect_validated_purge_scope`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs) and [`collect_subtree_containers_leaf_first`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs) verify candidate ancestry and root/Trash rules before destructive operations |
| `LocalPlacementCurrent` | `collect_validated_purge_scope` and [`collect_documents_in_containers`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs) capture the affected containers and documents before mutations begin; a remote deletion carries them through all of its runs as an immutable [`PurgeSelection`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_selection.rs) |
| `Prepare` | [`purge_or_unlink_synced_doc`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container.rs) compares each document's verified head with [`ExpectedPurgePlacement`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs) right before signing: its signed links, the selected root under its captured parent, and the signed Trash slot. It then invokes [`mutate_document_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs) (`DocumentLinkSetOp.Unlink`) or [`verify_and_commit_document_purge_proof`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge.rs) citing verified manifest paths |
| `RestoreRoot` | [`purge_container_tree_remote`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container.rs) deletes each folder through [`delete_folder_in_its_place`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_remote.rs), which signs a `container.delete` event with [`delete_container_signed`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_delete.rs) only if the verified path of the folder has the required ancestor on it (the chosen root for a folder below it, the captured parent for the root itself), and [`verify_document_purge_event`](../../../packages/core/crates/tearleads-core/src/keying/document/access/purge.rs) verifies the signed single-container path before terminal purge |
| `RestoreIntent` | [`delete_container_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_container_delete_purge.rs) and [`purge_or_empty_trash_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_container_delete_purge.rs) guard local teardown with [`ensure_intent_not_in_flight`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_container_mutations.rs) for `LocalIntentLane.ContainerCreate` and `LocalIntentLane.ContainerMove`, while [`has_unsynced_container_structural_intent`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) and [`count_pending_container_intents`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) track unsettled container intents |
| `Commit` | Before dispatch, `delete_folder_in_its_place` checks local emptiness via [`local_container_content`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs), and [`delete_container_on_server`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_remote.rs), for a single folder, via [`ensure_container_locally_empty`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs); [`deleteContainerWithExecutor`](../../../packages/api/src/workflows/containers/deleteContainer.ts) checks after locking the current organization state that the signed path is still the current one |
| `CanCommit` | [`purge_container_tree_local`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs), [`purge_local_document_rows`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs), and [`teardown_container_local`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container_local.rs) execute local deletions inside savepoints via [`delete_document_local_records`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) and [`delete_containers_cascade`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) |
| `DeletionStaysInScope` | Folder deletions and document mutations cite exact manifest paths; [`build_container_delete_request`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_delete.rs) signs no path without the chosen root on it |

Bounds are one candidate, four operation kinds, one placement move, and one
local restore intent at either the candidate or the selected root, and one
settled root restore outside the captured parent's subtree. These root
restores protect every candidate, including local-only content and documents
held directly by the root. A remote document purge or unlink compares the root's
signed parent in its exact request path; a local-only unit whose chain verifies
no remote container first verifies a remote ordinary root's own projection; the
root's own deletion is signed only while its non-null captured parent is on its
verified path. This is not an exact-parent constraint: an empty root that was
moved deeper beneath that ancestor is still deleted, under its new path, and a
parentless root has no parent to compare. Those moves are outside this model's
settled-root restore abstraction. The comparison of the signed path rejects a
remote request prepared before the move, for a document as for a folder. The
API compares it under the organization lock.
For local-only candidates, `collect_validated_purge_scope` and the local
savepoint teardowns in `purge_container_tree_local` run inside document and
folder deletion transactions.
The captured placement version abstracts both the document row and its ancestor
chain.
Implementation tests also cover local ancestors changing during remote
verification.

Before the scope runs,
[`purge_or_empty_trash_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_container_delete_purge.rs)
checks [`ensure_intent_not_in_flight`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_container_mutations.rs)
so structural container intents queued by this device do not race destructive
teardown. The guard only gates `CheckCandidate` and changes no commit rule, so
it adds no model action: any in-flight intent is refused.

Cryptographic verification is abstracted as an authenticated membership fact;
this model does not prove signature correctness or multiple concurrent moves.
The client intent recheck and remote commit are one atomic model step. For
remote operations, `PendingMoveSurvives` covers intents queued before the final
`beforeSubmit` check. A restore queued after that check while HTTP is in flight
can race the dispatched destructive request; this model does not prove
preservation in that window. Local deletion rechecks intents in its transaction.
The container ancestor check runs under the server's organization lock at the
actual remote commit.

Nine negative controls remove the candidate proof, exact document request path,
container commit check, late candidate placement-intent check, selected-root
restore check, document or folder transaction placement comparison, immutable
scope capture, or settled-root placement. Each must violate scope containment
or pending-work preservation. A quiescent in-scope candidate must delete
successfully, and every candidate terminates under weak fairness
of verification, preparation, and commit. A tenth control makes the rules
over-strict instead: `RefuseUnsettledLocal = TRUE`, which has no production
seam, refuses every local purge and violates `HonestQuiescentPurgeSucceeds`, so
that property is not satisfied by refusing everything.
