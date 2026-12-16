# Principal acknowledgement races

[`PrincipalAcknowledgementRace.tla`](./PrincipalAcknowledgementRace.tla) models
a signed compound receipt that arrives after an honest reader has recovered that
receipt or a later descendant.

| Model action or predicate | Production seam |
| --- | --- |
| `CapturePredecessor` | [`seal_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal_codec.rs) and [`open_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal_codec.rs) own sealed predecessor mutation evidence before dispatch; [`assert_authored_principal_operation_receipt`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal_codec.rs) authenticates the receipt |
| `Reader` | [`fetch_and_verify_principal_policy_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history.rs) and [`finalize_verified_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) save a newer authenticated prefix and admit its checkpoint before the originating acknowledgement |
| `PinOnlyReader` | [`advance_principal_policy_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/principal_policy_checkpoints.rs) (via [`commit_warmed_group_policies`](../../../packages/core/crates/tearleads-engine/src/sync/executor_principals.rs) and [`verify_and_commit_document_purge_proof`](../../../packages/core/crates/tearleads-engine/src/sync/purge.rs)) pins a verified head without advancing this scope's prefix |
| `UncoveredPin` | [`assert_no_checkpoint_rollback`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) and [`save_current_principal_policy_bundle`](../../../packages/core/crates/tearleads-client/src/repos/principal_policy.rs) guard a receipt older than a newer checkpoint pin without regressing or overwriting newer progress |
| `UncoveredPinIsNotIncident` | `save_current_principal_policy_bundle` treats an older receipt against a newer durable checkpoint as a non-incident no-op until scoped history covers the pin |
| `RecoverAndRetry` / `RetryDeferredReceipt` | A later `fetch_and_verify_principal_policy_history` call covers the pin, and [`persist_committed_group_policy_bundles`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_org_policy_persist.rs) or [`recover_journaled_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs) settles the receipt |
| `Prepare` | [`load_verified_principal_history_entry`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_proof.rs) authenticates the live prefix and proves the receipt against its Merkle history root |
| `Commit` | [`persist_verified_history_rows`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) writes entries, Merkle nodes, prefix, checkpoint, and policy bundle inside one `run_in_savepoint` transaction |
| `LostCAS` | [`save_principal_history_prefix`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_stages.rs) and [`discard_principal_history_prefix`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_stages.rs) guard prefix updates against concurrent writers without recording an incident |
| `ReceiptIsOnCurrentBranch` | [`verify_history_references`](../../../packages/core/crates/tearleads-core/src/keying/principal/history/references.rs) (via `load_verified_principal_history_entry`) proves receipt membership in the current branch even when a reader advanced the version |
| `ProgressIsMonotonic` | `save_principal_history_prefix` and `advance_principal_policy_checkpoint` cannot replace a newer prefix or checkpoint with an older acknowledged head |

Bounds are two principals, a predecessor, its acknowledged successor and one
later descendant. One reader can recover either the receipt branch or a fork,
before or after preparation, with or without
[checkpoint](../../../docs/glossary/sync.md#checkpoint) admission, or pin a
[head](../../../docs/glossary/sync.md#head) without a scoped prefix. A receipt older
than such a pin is deferred as an ordinary retryable error even when the pin
lies on a fork: its branch is unknown until scoped history covers it.
`DeferralNeedsUncoveredPin` keeps that outcome from replacing ordinary
completion. `RecoverAndRetry` models the later scoped read and host retry, after
which an honest receipt completes and a fork refuses. Signatures, private prefix
authentication and Merkle membership proofs are abstracted as the authenticated
branch relation. Runtime tests exercise real signatures, SQLite transactions,
private progress and proof verification. The model treats compound writes as one
atomic action; injected SQL failure tests cover rollback. It does not model
arbitrary reader starvation: production permits eight local publication attempts
(seven retries) before returning an ordinary retryable error. The model assumes
weak fairness of local reconciliation and of the later scoped read and host
retry. It does not claim progress while history remains unavailable or a host
never retries. Under those assumptions, `HonestReceiptCompletes` requires actual
publication; deferral alone does not satisfy it. Six negative controls
independently remove predecessor capture, receipt ancestry, monotonic
publication, CAS retry, uncovered-pin deferral and the deferred receipt's
recovery/retry.

[`admin_policy_history_security_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin_policy_history_security_tests.rs)
exercises principal policy history checkpoints, rollback refusal, and concurrent
fork detection in the Rust engine.
