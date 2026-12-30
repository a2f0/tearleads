//! Target-neutral Tearleads client engine runtime uniting native/`wasm32`
//! Loro CRDT documents, all 26 document projectors, transactional SQLite
//! materialization over [`tearleads_client::ports::StoragePort`], encrypted
//! blob v2 streaming, and `.tbu` v19 backup export/restore pipelines.

/// Organization administration and Root administration imperative workflows.
pub mod admin;
/// User registration, device enrollment/management, multi-device pairing, 2FA,
/// and active session workflows over `tearleads-client` ports.
pub mod auth;
/// End-to-end `.tbu` v19 local backup codec, export, and verified restore.
pub mod backup;
/// Encrypted Blob Store v2 chunked AES-256-GCM streaming and PBKDF2-SHA256.
pub mod blobs;
/// Native and `wasm32` Loro CRDT runtime and structured document shape helpers.
pub mod crdt;
/// Interactive CRDT document editing sessions, history timeline replay & blame,
/// bounded FTS5/calendar/container backfill, and device-first local projections.
pub mod editing;
/// Compact, infallible `serde_json::Value` object/array builders for WASM size.
pub mod json_build;
/// Local keyring persistence, HKDF purpose derivation, and PIN double-wrapping.
pub mod keyring;
/// Transactional SQLite projection materializer over `StoragePort`.
pub mod materializer;
/// All 26 Tearleads document projectors (titles, validation, search, calendar,
/// and `contact_projection` row extraction).
pub mod projectors;
/// Continuity & demo dataset seeding, deterministic derivations, `verify-seed`,
/// and `seed-sync-refusals` fixture generation.
pub mod seed;
/// Target-neutral imperative sync transport, PQC/AEAD/HKDF crypto codecs,
/// authentication/device-chain verification, and principal policy sync.
pub mod sync;
/// Atomic Gate 3 transparency-log proof verification, dual-pin CAS, freshness,
/// and durable `security_incidents` enforcement over `StoragePort`.
pub mod transparency;
/// Target-neutral mountable Virtual Filesystem (VFS) projection and sync-ready
/// in-place note editing over `StoragePort` + `BlobStorePort` + `RngPort`.
pub mod vfs;

#[cfg(test)]
mod admin_cross_org_identity_isolation_tests;
#[cfg(test)]
mod admin_damaged_policy_tests;
#[cfg(test)]
mod admin_granted_folders_tests;
#[cfg(test)]
mod admin_grants_billing_tests;
#[cfg(test)]
mod admin_group_commit_deleted_tests;
#[cfg(test)]
mod admin_group_commit_fixtures;
#[cfg(test)]
mod admin_group_commit_founder_tests;
#[cfg(test)]
mod admin_group_commit_member_key_tests;
#[cfg(test)]
mod admin_group_commit_tests;
#[cfg(test)]
mod admin_group_commit_vector_tests;
#[cfg(test)]
mod admin_group_metadata_tests;
#[cfg(test)]
mod admin_invented_identity_fixtures;
#[cfg(test)]
mod admin_key_look_facts_tests;
#[cfg(test)]
mod admin_key_look_schedule_tests;
#[cfg(test)]
mod admin_leave_request_check_fixtures;
#[cfg(test)]
mod admin_leave_request_check_tests;
#[cfg(test)]
mod admin_member_identity_tests;
#[cfg(test)]
mod admin_org_create_tests;
#[cfg(test)]
mod admin_org_read_model_edge_tests;
#[cfg(test)]
mod admin_org_read_model_tests;
#[cfg(test)]
mod admin_personal_org_rotation_fixtures;
#[cfg(test)]
mod admin_personal_org_rotation_stale_tests;
#[cfg(test)]
mod admin_personal_org_rotation_tests;
#[cfg(test)]
mod admin_policy_history_page_admins_tests;
#[cfg(test)]
mod admin_policy_history_page_denied_tests;
#[cfg(test)]
mod admin_policy_history_page_fixtures;
#[cfg(test)]
mod admin_policy_history_page_local_tests;
#[cfg(test)]
mod admin_policy_history_page_tests;
#[cfg(test)]
mod admin_policy_history_page_warm_tests;
#[cfg(test)]
mod admin_policy_history_prune_tests;
#[cfg(test)]
mod admin_policy_history_resume_security_tests;
#[cfg(test)]
mod admin_policy_history_resume_tests;
#[cfg(test)]
mod admin_policy_history_security_tests;
#[cfg(test)]
mod admin_policy_history_tests;
#[cfg(test)]
mod admin_policy_journal_tests;
#[cfg(test)]
mod admin_policy_tests;
#[cfg(test)]
mod admin_root_ops_tests;
#[cfg(test)]
mod admin_root_tests;
#[cfg(test)]
mod admin_roster_vouching_checkpoint_tests;
#[cfg(test)]
mod admin_roster_vouching_fixtures;
#[cfg(test)]
mod admin_roster_vouching_tests;
#[cfg(test)]
mod admin_roster_vouching_unknown_signer_tests;
#[cfg(test)]
mod admin_rotation_after_refusal_tests;
#[cfg(test)]
mod admin_shared_org_rotation_carol_fixtures;
#[cfg(test)]
mod admin_shared_org_rotation_direct_fixtures;
#[cfg(test)]
mod admin_shared_org_rotation_direct_tests;
#[cfg(test)]
mod admin_shared_org_rotation_fixtures;
#[cfg(test)]
mod admin_shared_org_rotation_folder_fixtures;
#[cfg(test)]
mod admin_shared_org_rotation_folder_tests;
#[cfg(test)]
mod admin_shared_org_rotation_history_fixtures;
#[cfg(test)]
mod admin_shared_org_rotation_recipient_tests;
#[cfg(test)]
mod admin_shared_org_rotation_refusal_tests;
#[cfg(test)]
mod admin_shared_org_rotation_retry_tests;
#[cfg(test)]
mod admin_shared_org_rotation_tests;
#[cfg(test)]
mod admin_unknown_signer_tests;
#[cfg(test)]
mod auth_device_descriptor_peer_tests;
#[cfg(test)]
mod auth_device_descriptor_tests;
#[cfg(test)]
mod auth_device_descriptor_vectors_tests;
#[cfg(test)]
mod auth_device_enrollment_tests;
#[cfg(test)]
mod auth_device_field_update_tests;
#[cfg(test)]
mod auth_device_genesis_test_helpers;
#[cfg(test)]
mod auth_device_pairing_tests;
#[cfg(test)]
mod auth_device_pin_and_edge_tests;
#[cfg(test)]
mod auth_device_recovery_tests;
#[cfg(test)]
mod auth_device_security_tests;
#[cfg(test)]
mod auth_enrolled_signer_tests;
#[cfg(all(test, feature = "billing"))]
mod auth_org_create_restore_tests;
#[cfg(test)]
mod auth_org_create_stale_device_tests;
#[cfg(test)]
mod auth_register_tests;
#[cfg(test)]
mod auth_root_pop_tests;
#[cfg(test)]
mod auth_two_factor_sessions_tests;
#[cfg(test)]
mod backup_e2e_tests;
#[cfg(test)]
mod backup_refusal_tests;
#[cfg(test)]
mod backup_repair_tests;
#[cfg(test)]
mod backup_stream_large_tests;
#[cfg(test)]
mod backup_stream_tests;
#[cfg(test)]
mod backup_tests;
#[cfg(test)]
mod blobs_tests;
#[cfg(test)]
mod crdt_interop_tests;
#[cfg(test)]
mod editing_backfill_projection_tests;
#[cfg(test)]
mod editing_blame_oplog_tests;
#[cfg(test)]
mod editing_deferred_search_tests;
#[cfg(test)]
mod editing_held_births_tests;
#[cfg(test)]
mod editing_history_blame_tests;
#[cfg(test)]
mod editing_history_verify_tests;
#[cfg(test)]
mod editing_local_projection_tests;
#[cfg(test)]
mod editing_projection_edge_tests;
#[cfg(test)]
mod editing_queue_exists_tests;
#[cfg(test)]
mod editing_session_base_version_tests;
#[cfg(test)]
mod editing_session_guards_tests;
#[cfg(test)]
mod editing_session_sync_tests;
#[cfg(test)]
mod editing_sessions_tests;
#[cfg(test)]
mod keyring_tests;
#[cfg(test)]
mod materializer_avatar_tests;
#[cfg(test)]
mod materializer_calendar_tests;
#[cfg(test)]
mod materializer_tests;
#[cfg(test)]
mod projector_parity_tests;
#[cfg(test)]
mod redaction_tests;
#[cfg(test)]
mod storage_full_tests;
#[cfg(test)]
mod sync_attachments_hydrate_detach_tests;
#[cfg(test)]
mod sync_attachments_kat_tests;
#[cfg(test)]
mod sync_attachments_security_tests;
#[cfg(test)]
mod sync_attachments_upload_edge_tests;
#[cfg(test)]
mod sync_attachments_upload_tests;
#[cfg(test)]
mod sync_canary_and_parity_tests;
#[cfg(test)]
mod sync_carried_rekey_stages_policy_tests;
#[cfg(test)]
mod sync_carried_rekey_stages_resign_tests;
#[cfg(test)]
mod sync_carried_rekey_stages_tests;
#[cfg(test)]
mod sync_container_carried_rekeys_tests;
#[cfg(test)]
mod sync_container_create_share_tests;
#[cfg(test)]
mod sync_container_crypto_tests;
#[cfg(test)]
mod sync_container_group_history_tests;
#[cfg(test)]
mod sync_container_query_helpers;
#[cfg(test)]
mod sync_container_rekey_move_tests;
#[cfg(test)]
mod sync_container_repair_tests;
#[cfg(test)]
mod sync_container_replay_security_tests;
#[cfg(test)]
mod sync_container_security_tests;
#[cfg(test)]
mod sync_container_stale_projection_helpers;
#[cfg(test)]
mod sync_container_stale_projection_tests;
#[cfg(test)]
mod sync_container_test_helpers;
#[cfg(test)]
mod sync_containers_tests;
#[cfg(test)]
mod sync_coordinator_lifecycle_tests;
#[cfg(test)]
mod sync_coordinator_tests;
#[cfg(test)]
mod sync_coverage_tests;
#[cfg(test)]
mod sync_crypto_bridges_tests;
#[cfg(test)]
mod sync_crypto_tests;
#[cfg(test)]
mod sync_device_chain_security_tests;
#[cfg(test)]
mod sync_device_chain_tests;
#[cfg(test)]
mod sync_document_ancestor_rekey_tests;
#[cfg(test)]
mod sync_document_flow_tests;
#[cfg(test)]
mod sync_document_frontier_tests;
#[cfg(test)]
mod sync_document_guards_tests;
#[cfg(test)]
mod sync_document_idle_pull_tests;
#[cfg(test)]
mod sync_document_recovery_tests;
#[cfg(test)]
mod sync_document_stale_heal_keyring_helpers;
#[cfg(test)]
mod sync_document_stale_heal_tests;
#[cfg(test)]
mod sync_document_voids_tests;
#[cfg(test)]
mod sync_false_deletions_tests;
#[cfg(test)]
mod sync_folder_deletion_helpers;
#[cfg(test)]
mod sync_lane_guards_tests;
#[cfg(test)]
mod sync_left_organization_tests;
#[cfg(test)]
mod sync_memberships_tests;
#[cfg(test)]
mod sync_principal_policy_tests;
#[cfg(test)]
mod sync_projections_tests;
#[cfg(test)]
mod sync_projections_verify_tests;
#[cfg(test)]
mod sync_purge_tests;
#[cfg(test)]
mod sync_quarantine_tests;
#[cfg(test)]
mod sync_realtime_tests;
#[cfg(test)]
mod sync_rebase_and_guards_tests;
#[cfg(test)]
mod sync_remote_reset_tests;
#[cfg(test)]
mod sync_root_membership_edge_tests;
#[cfg(test)]
mod sync_root_membership_tests;
#[cfg(test)]
mod sync_transport_security_tests;
#[cfg(test)]
mod sync_transport_tests;
#[cfg(test)]
mod sync_version_vector_catchup_tests;
#[cfg(test)]
mod tail_import_tests;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod transparency_enforce_concurrency_tests;
#[cfg(test)]
mod transparency_enforce_evidence_tests;
#[cfg(test)]
mod transparency_enforce_tests;
#[cfg(test)]
mod transparency_wire_followup_tests;
#[cfg(test)]
mod transparency_wire_tests;
#[cfg(test)]
mod verified_read_race_tests;
