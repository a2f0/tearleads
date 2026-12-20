# Engine functions that nothing calls

A text search found 154 functions in the Rust engine that no production code
seems to call. This list says for each job whether it is dead, done by other
code, or lost. It belongs to
[what the engine cutover lost](engine-cutover-gaps.md), which describes the
losses. Numbers like "entry 14" refer to that document.

The search covered `tearleads-client` and `tearleads-engine`. A second one
looked for calls in every crate, the command line and the simulator among them,
and found a caller for two. The search ran before
[#4129](https://github.com/a2f0/tearleads/pull/4129), which put seven of the
functions to use; the table below marks them. Line numbers are from `5eb6eb47f`.
Everything here is **read**, not run, unless an entry says otherwise.

The words used below:

- **Called:** the search missed a caller.
- **Done elsewhere:** other code does the job now. The function can go.
- **Dead:** nothing needs the job. The function can go.
- **Lost:** the old client did the job and nothing does it now.

Before deleting one, change the documents that name it. See
[Documents that name these functions](#documents-that-name-these-functions).
Move or remove its tests as well. Some are in other crates: the live API tests in
`tearleads-host` call `fetch_and_verify_purge_proof` and `sync_principal`, and
those in `tearleads-cli` call `list_user_devices`. The repository tests in
`tearleads-sqlite` call many of the rest.

## Lost

| Job | Functions | Where |
| --- | --- | --- |
| Holding back a removal the server cannot prove | `hold_container_document_tombstones`, `refute_container_document_tombstone_holds`, `list_hidden_tombstone_holds_for_documents`, `delete_tombstone_holds_by_pairs`, `prune_orphaned_holds_and_list_live` | Entry 1, B12 |
| Remembering that a listed document must be read | `request_document_listing_revalidations`, `list_owed_document_listing_revalidations`, `settle_document_listing_revalidation`, `forget_unheld_document_listing_revalidations` | Entry 4. **In use** since #4129, keep them |
| Remembering that a folder's name must be read | `request_container_metadata_revalidation`, `list_container_metadata_revalidations`, `settle_container_metadata_revalidation` | Entry 4. **In use** since #4129, keep them |
| Refusing a folder whose grant was dropped | `is_principal_grant_retired` | Entry 3, Team A |
| Leaving rejected updates out of attribution | `list_final_void_update_ids` | Entry 11, B13 |
| Deleting attachment bytes nothing names | `queue_orphan_blob_reclaims`, `list_orphan_blob_reclaims`, `acknowledge_orphan_blob_reclaim`, `is_blob_storage_key_referenced` | Entry 12, B14 |
| Checking a leave request | `verify_organization_leave_request` | Entry 16, B18 |
| Refusing a folder in an organization it left | `is_container_binding_superseded` | Entry 17, described below |
| Checking a restored folder before its fence is cleared | `verify_container_restoration_destination` | Entry 18, described below |
| Isolating a document that crashes the app | `write_loro_window`, `delete_own_loro_window`, `list_foreign_loro_windows`, `mark_loro_windows_not_counting`, `get_loro_isolation`, `set_loro_isolation`, `delete_document_loro_state` | Entry 19, described below |
| Restoring a store subscription | `remove_native_restore_provisioning_attempt` | Entry 20 |
| Keeping group names for the next start | `save_org_group_display_names` | Entry 13 |
| Sending an imported file whose first edit is held back | `list_deferred_tail_document_scopes` | Entry 13, lost in part |
| Citing the new parent in folders below a changed one | `recite_container`, `recite_held_descendants` | Entry 13, lost in part, described below |

### An organization that a folder left can list it again

When a purged organization is recovered, its folders move to a new one. The
device records that each folder left the old organization
([`remote_reset.rs:319`](../../../packages/core/crates/tearleads-engine/src/sync/remote_reset.rs)).
Before, a listing that put such a folder back there was refused, whatever its
signature said. Now nothing reads the record (`is_container_binding_superseded`,
[`containers.rs:429`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs)).

A dishonest server can replay the old placement. Usually a recovery gives
folders new ids, so few folders are affected. How sure: the missing caller is
certain, the effect is read.

**Fix:** ask the record when a listed folder is checked against its signed head.
Team B, after B17.

### A folder comes back without proof

A folder the user lost access to is fenced, so that an old answer cannot bring
it back. The server lifts the fence with a `restorationId` in the listing. The
engine accepts any new one
([`containers_fence.rs:86`](../../../packages/core/crates/tearleads-engine/src/sync/containers_fence.rs)).
Before, the client read the folder's signed head first.
`verify_container_restoration_destination`
([`coordinator_exec.rs:150`](../../../packages/core/crates/tearleads-engine/src/sync/coordinator_exec.rs))
does that, and nothing calls it.

A dishonest server can make a lost folder show up again, under a parent of its
choice. It gives no keys. A folder fenced as deleted stays away.

**Fix:** the same check as in entry 14. Team B, after B17.

### A document that crashes the app is opened again and again

Before, the client wrote down which document it was about to load. If the app
died while loading, the next start counted that, and after three times set the
update aside. The tables and the decisions were ported
([`document_loro.rs:119`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs)),
and nothing writes them.

An update that crashes the document library would crash the app on every start.
Only someone who may write in the folder can make one, and no such update is
known. How sure: the missing caller is certain. Whether Rust code can still be
crashed this way was not tried.

**Fix:** decide first whether the Rust library needs it. If not, delete the code
and the part of `VoidUpdateProgress` that models it. Nobody takes this now.

### Folders below a changed folder are not signed again

A signed folder names the signed head of its parent. When the parent changes,
the old client signed the folders below it again in the background, after a
share, a move, a revoke and a rekey (`child/mutationSubmit.ts:208` in
`f55c81e03^`). The engine has the code (`recite_held_pinned_descendants`,
[`workflows_move_recite.rs:337`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_move_recite.rs)).

| Change | Signs the folders below again | Where |
| --- | --- | --- |
| Share with a user or a group | Yes | [`commands_remote_containers.rs:398`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_containers.rs) |
| Group change | Yes | [`commands_remote_org_remat.rs:208`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_org_remat.rs) |
| Key change of a personal organization | Yes | [`personal_org_rotation_remat.rs:409`](../../../packages/core/crates/tearleads-engine/src/admin/personal_org_rotation_remat.rs) |
| Move | No. The app queues a move and sync sends it | [`move_intent_replay.rs:171`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs), then `:213` settles it |
| Revoke | No. The app asks for it in [`engineOrgGrantRevocation.ts:167`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgGrantRevocation.ts) | [`commands_remote_containers_rotate.rs:132`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_containers_rotate.rs) |
| Rekey | No. Sync does it by itself before it sends an edit | [`ancestor_repair.rs:183`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/ancestor_repair.rs) |

`commands_remote_containers_rotate.rs` also had a direct move and a direct
rekey, which the app did not use. They are gone, and with the move the only
caller of `replay_move_container` outside the tests.

A move, a revoke and a rekey do sign those folders below that the server says
need a new key. The others keep the older head.

A user notices nothing. A dishonest server can show the older evidence beside
those folders for longer.

**Fix:** call the function in the three places. Team A.

### Found while commands were removed

Three small losses turned up when the commands that nobody sends were taken out
of the engine. All of this is read, not run.

| Lost | What a user notices | Suggested fix |
| --- | --- | --- |
| The list of finished downloads. The engine records them ([`sync_download_history.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_download_history.rs)), but the panel reads the SDK's own list, and nothing calls `recordDomainCompletedDownload` ([`downloadHistory.ts:117`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts)) any more. Before, `downloadCompletion.ts` and `metadataDownloadCompletion.ts` did | Explorer's Downloads panel never shows a finished download | Read the engine's list (`listDownloadHistory`) |
| The security incident for a group whose signed name differs from the shown one. The share is still refused, but [`engineContainerContentsOps.ts:350`](../../../packages/client-sdk/src/engine-workflows/containers/engineContainerContentsOps.ts) only logs it and returns `false` | The share fails without a reason, and System Monitor lists no incident | Let the engine record it. Then `recordSecurityIncident` can go |
| Text in an open note that could not be saved, when another device purges the note. The engine keeps a purged note if something in the database is unsent ([`purge.rs:236`](../../../packages/core/crates/tearleads-engine/src/sync/purge.rs)), but does not ask the open note, and then closes it ([`session_manager.rs:129`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs)). Whether the old client lost it too was not checked | The note closes and that text is gone. Rare: every edit is saved at once, so it takes a failed save just before | Count an open note with unsaved text as unsent work |

One more command that nobody sends is no loss. `rotateDeviceKeyEpoch` renews a
user's key without removing a device. The old client (commit `337225559`) had no
caller for it either. It sent `removeDevice`, which renews the key itself
([`device_management_ops.rs:35`](../../../packages/core/crates/tearleads-engine/src/auth/device_management_ops.rs)),
and the app still does. So the command can go.

## Called

`diff_organization_group_heads` and `diff_principal_projection_members` run for
every page of policy history
([`policy_history_page.rs:121`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page.rs)
and `:220`).

## Done elsewhere

### Finding documents

The old client kept a queue of documents it had heard of and not read yet
(`begin_discovery_generation`, `stage_pending_document_discoveries`,
`list_due_pending_discoveries`, `acknowledge_pending_discoveries`,
`next_pending_discovery_retry_at`). The engine keeps no such queue. At start it
asks for every document it has no content for (`enqueue_unhydrated_documents`,
[`sync_durable_recovery.rs:373`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_durable_recovery.rs)).
It missed a newer version of a document it did hold. That was entry 4, and
`enqueue_owed_document_reads` in the same file asks for those now.

The heads the old client saved beside the queue
(`save_document_discovery_head`, `get_document_discovery_head`) were its
evidence about a listing. That part is entry 1. Rebuild Sync State clears the
tables itself
([`remote_reset_clear.rs:52`](../../../packages/core/crates/tearleads-engine/src/sync/remote_reset_clear.rs)),
so `clear_discovery_evidence_on_remote_reset` can go.

### Folders that only left metadata behind

When a user lost access to a folder with unsent work, the old client kept the
folder's metadata. When access came back it ran a sweep, with up to five tries
(`request_dormant_metadata_sweeps_for_user`,
`claim_dormant_metadata_sweep_attempt`,
`list_dormant_metadata_sweep_requests`,
`complete_dormant_metadata_sweep_request`,
`list_dormant_container_metadata_by_org`).

The engine has no sweep and needs none. It still keeps the metadata
([`containers_removal.rs`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs)).
A membership change lists all root folders again without a saved position
([`containers_membership.rs:171`](../../../packages/core/crates/tearleads-engine/src/sync/containers_membership.rs)),
then lists below them, and a listed folder clears its mark
([`containers_apply.rs:395`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs)).
A failed listing is tried again by its lane. The Recovery view shows what stays
behind.

`forget_unheld_document_lanes` belonged to the same cleanup, and
`containers_removal.rs` does it. `list_root_lane_containers` is dead.

### Resuming an organization after a pause

`delete_matching_org_resume_resets` removed a note that said "list this
organization from the start". The engine writes the notes
([`sync_memberships.rs:100`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_memberships.rs))
and nothing acts on them. It does not have to: folders of a paused organization
are not listed, so their positions do not move, and resuming lists the root
folders without a position. The notes are dead data and can go as well, but not
with this one function: the table, the pause state and the `resumeResets` field
that the engine reports carry them too.

### Index backfill

`run_index_backfill_batch` is a wrapper. The app calls
`run_index_backfill_batch_with_cursor` through
[`commands_sessions_history.rs:254`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_sessions_history.rs).
`read_index_backfill_progress` and the coordinator in
[`document_index_coordinator.rs`](../../../packages/core/crates/tearleads-client/src/subsystems/document_index_coordinator.rs)
(`on_runtime_ready_changed`, `report_outcome`, `request_refresh`) are dead. The
app has its own in `engineDocumentIndexes.ts`.

### Policy and group keys

| Functions | Does the job now |
| --- | --- |
| `fetch_and_verify_projection_policy_history` | `PolicyHistoryReadStep` ([`policy_history_step.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step.rs)) |
| `fetch_organization_policy_history_page`, `verify_organization_directory_payload` | The step versions in [`policy_history_page_step.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_step.rs), since [#4125](https://github.com/a2f0/tearleads/pull/4125) |
| `fetch_principal_member_envelopes` | [`step_policy_warmup_verify.rs`](../../../packages/core/crates/tearleads-engine/src/sync/step_policy_warmup_verify.rs) and [`roster_vouching.rs`](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching.rs) |
| `reclaim_principal_history_nodes` | `reclaim_nodes_in_tx` ([`principal_history_retention.rs:163`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_retention.rs)), called wherever a saved stage or prefix changes |
| `delete_principal_policy_caches_by_ids`, `delete_principal_policy_caches_for_principals`, `clear_org_principal_history_and_archive`, `delete_manifest_bundles_for_organization` | Rebuild Sync State, in `remote_reset_clear.rs` |
| `clear_org_presentation_denial` | The read model's own writes, in `org_read_model_apply.rs` |
| `build_initial_organization_policy` | Registration, in `register_policies.rs` |

### Documents, devices and usage

| Functions | Does the job now |
| --- | --- |
| `verify_remote_history_against_local`, `verify_update_sequence_in_scratch` | `VerifyDocumentHistoryStepMachine` ([`step_doc_verify.rs:152`](../../../packages/core/crates/tearleads-engine/src/sync/step_doc_verify.rs)) |
| `fetch_and_verify_purge_proof` | `RecoverDocumentPurgeStep` ([`step_doc_purge.rs:70`](../../../packages/core/crates/tearleads-engine/src/sync/step_doc_purge.rs)) |
| `take_purge_hint_document_ids` | [`sync_runtime_events.rs:133`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_runtime_events.rs) |
| `set_removed_slot_states` | The slot states are saved ([`step_attach_detach.rs:125`](../../../packages/core/crates/tearleads-engine/src/sync/step_attach_detach.rs)) |
| `list_user_devices` | `DeviceListReadStep` ([`commands_verified_device_read.rs:196`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_verified_device_read.rs)) |
| `load_document_summary` | `load_document_summary_core` ([`commands_queries.rs:286`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_queries.rs)) |
| `load_local_organization_data_usage`, `load_org_profile_document_ids` | Both come with the read model ([`commands_org_read_model.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_org_read_model.rs)) |
| `replace_document_attachment`, `remove_document_attachments`, `delete_document_row`, `list_recorded_attachment_slot_ids` | The versions in [`session_ops.rs`](../../../packages/core/crates/tearleads-engine/src/editing/session_ops.rs) that leave the commit to the caller |
| `settle_local_intent_cas`, `list_local_intents_by_lane_status` | The settle functions in [`intent_ops.rs`](../../../packages/core/crates/tearleads-client/src/repos/intent_ops.rs), and the bounded list |

## Dead

**Reconnect states.** `reconnect_refresh_state`, `catch_up_state` and
`tree_catch_up_status`
([`realtime.rs:83`](../../../packages/core/crates/tearleads-engine/src/sync/realtime.rs))
only let tests look at the states. The states themselves are used. The loss
around them, no catch-up while the connection is down, is entry 5.

**Void verdicts.** `is_import_judge_stage`. The other one is entry 11.

**`LocalProjectionCoordinator`**
([`local_projection.rs:28`](../../../packages/core/crates/tearleads-engine/src/editing/local_projection.rs)),
all of it: `begin_foreground_activity`, `end_foreground_activity`,
`hydrate_from_storage`, `hydration_status`,
`identify_discovered_documents_to_prime`, `refresh_persisted_document`,
`remove_persisted_document`, `set_active_container`, `update_runtime`. The app's
stores hold this state.

**Wrappers and getters** that production code goes around:

- Storage and schema: `ensure_all_client_tables`, `execute_on_storage_port`,
  `has_pending_request`, `get_untitled_document_title`,
  `get_contact_projection`, `list_attachment_projections_by_storage_key`,
  `rekey_intent_link_targets`, `list_all_principal_policy_bundles`.
- Sessions and documents: `apply_edit`, `is_open`, `open_local_ids`,
  `project_loro_document`, `resolve_op_id_attribution`,
  `order_history_stops_by_lamport`, `encode_version_vector_counters`,
  `decrypt_document_loro_update`, `query_document_pulls`.
- Files and backups: `encode_backup_archive`, `open_blob_source_at`,
  `inner_mut`, `insert_raw`, `passphrase_key`, `encrypt_blob_bytes`,
  `with_range_chunk_bytes`.
- Keyring: `serialize_manifest`, `decode_sqlite_key`,
  `is_pin_code_wrapped_envelope`, `delete_session`, `derive_key`, `insert_key`,
  `keystore_mut`, `manifest_store_mut`.
- Sync: `sync_principal`, `into_sync_client`, `peek_ready_doc_sync_ids`,
  `active_worker_count`, `is_authoritative_not_found`, `is_conflict_with_code`,
  `is_not_found_with_code`, `cached_verified_container_projection`,
  `register_trusted_user_chain`, `with_runtime_peer_seed`,
  `verify_document_link_set_bundle`, `index_bundles_by_hash`,
  `collect_projection_container_event_deps`.
- Compiled only for tests (`#[cfg(test)]`):
  `verify_adoptable_self_authored_create`, `resolve_document_peer_id`,
  `for_projection`, `single_direct_container`.

## Session methods that throw

Not Rust, but the same kind of gap. These methods of the old session only throw
([`engineShellSession.ts`](../../../packages/client-sdk/src/client/session/engineShellSession.ts)).
The app always runs with the engine, and each caller marked "no" takes the
engine's way instead. All of this is read.

| Method | Line | Can the app reach it? |
| --- | --- | --- |
| `prepareNativeSubscriptionRestoreOrganization` | 210 | **Yes**, [`useRestoreOrganizationWiring.ts:22`](../../../packages/app/src/mini-apps/org-manager/billing/useRestoreOrganizationWiring.ts). Entry 20 |
| `completeNativeSubscriptionRestoreOrganization` | 136 | Not today: `useRestoreOrganizationWiring.ts:54` comes after the step above. Entry 20 |
| `bootstrapLocalRootContainer` | 117 | No. [`useBootstrapCryptoSessionContainer.ts:89`](../../../packages/app/src/providers/crypto/useBootstrapCryptoSessionContainer.ts) waits for the engine, and [`localIdentityGeneration.ts:72`](../../../packages/app/src/providers/identity/localIdentityGeneration.ts) and [`localIdentitySwitching.ts:273`](../../../packages/app/src/providers/identity/localIdentitySwitching.ts) are skipped with it |
| `createOrganization` | 132 | No. [`useOrgSwitcher.ts:74`](../../../packages/app/src/mini-apps/org-manager/organization/useOrgSwitcher.ts) needs an open database, and that is the engine |
| `login` | 152 | No. [`useCryptoAuthActions.ts:95`](../../../packages/app/src/providers/crypto/useCryptoAuthActions.ts) first waits until the engine is open |
| `registerIdentity` | 216 | No. [`useRegisterCurrentIdentity.ts:124`](../../../packages/app/src/identity/useRegisterCurrentIdentity.ts) is offered only with the engine open |
| `clearRemoteSyncState` | 128 | No caller. The engine has its own command of that name |
| `recoverPurgedOrganization` | 220 | No caller. The app recovers through the engine |

An engine that closes between the check and the call would still lead to `login`
or `createOrganization`. The user then sees an error and can try again.

## Not settled

- **Older group keys.** The old client archived a member's earlier group keys
  (`upsert_principal_key_envelope_archive`,
  `select_key_envelope_candidates_for_fingerprint`,
  `retain_principal_policy_bundle`, `find_indexed_bundle_heads`) to open a
  folder key that was still sealed to one. The engine opens the current group
  key only
  ([`policy_snapshot.rs:291`](../../../packages/core/crates/tearleads-engine/src/admin/policy_snapshot.rs)).
  A rotation seals every folder of the group again, so nothing should need an
  older key. That was not proven. A folder the rotation misses would not open.
- **A damaged saved policy history.** The old client threw away a saved prefix
  or stage that did not verify (`discard_principal_history_prefix`,
  `discard_principal_history_stage`) and started over. In the engine only
  Rebuild Sync State deletes them. Whether a damaged one blocks the history
  until then was not checked. It takes damage on the device itself.
- **Reusing saved folder evidence after a restart**
  (`list_org_kek_level_headers`, `list_recent_org_manifest_bundles`,
  `drop_held_manifest_bundles_matching_digest`,
  `drop_manifest_bundles_by_hashes`). If it is not reused, the device downloads
  more than it has to. Nothing else depends on it.

## Documents that name these functions

Some documents name a function from this list as the production code. Those
under "Lost" promise something that does not happen. Correct them with the fix,
or when the function goes.

- [Organization memberships](../../principals/organization-memberships.md): the
  check of leave requests.
- [Access and content](../../security-guarantees/access-and-content.md): citing
  the new parent after a move, a rekey and a revoke.
- [Orphan and container recovery](../../sync/orphan-and-container-recovery.md),
  the [sync overview](../../sync/README.md), the
  [edge cases](../../sync/edge-cases.md) with their
  [statuses](../../sync/edge-cases/model-and-statuses.md) and
  [scenarios](../../sync/edge-cases/scenarios.md), and
  [container access](../../protocol-specification/tlp-03-container-access.md):
  the dormant metadata sweep.
- [Local keyring](../client-sdk/local-keyring.md): the two subscription restore
  calls.
- [Runtime behavior](../client-sdk/runtime-behavior.md),
  [Principal directory bindings](../principals/principal-directory-bindings.md),
  [Principal history recovery](../principals/principal-history-recovery.md) and
  the model `PrincipalRecoveryReuse`:
  `fetch_and_verify_projection_policy_history`.
- The mapping tables of these models: `DiscoveryLaneResumption`, `VoidUpdateProgress`,
  `ContainerTombstoneRecovery`, `DocumentListingConvergence`,
  `DocumentMovePlacement`, `DocumentCreateAdoption`, `ContainerCreateAdoption`,
  `PurgeRecovery`, `AttachmentReaddReconcile`, `AttachmentRemovedSlotDetach`,
  `PendingAttachmentDetach`, `SharedCopyReclaim`, `UnacknowledgedInput`,
  `DeferredTailSettlement`, `OrganizationScope`, `NoBrickedDevice` and
  `PrincipalAcknowledgementRace`. They are in the
  [list of models](../../../formal/tla/models.md) and in the
  [index of the document sync models](../../../formal/tla/document-sync/README.md).
  A model that checks code nobody runs proves nothing about the app.
