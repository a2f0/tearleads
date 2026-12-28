//! Co-located browser Dedicated Worker WASM runtime over `tearleads-engine`,
//! `tearleads-client`, and `tearleads-core` (SQLite migrations, Loro CRDT
//! editing, document projections, FTS5 search, backups, and sync runtime).

mod backup_stream_ops;
mod backup_stream_store;
mod cmd_errors;
/// Coarse domain command dispatcher (`#[cfg(test)]` legacy JSON harness + shared schema helper).
mod commands;
mod commands_answered_workflow;
mod commands_backup;
#[cfg(test)]
mod commands_backup_stream;
mod commands_blob_info;
mod commands_bootstrap;
mod commands_calendar_queries;
mod commands_contacts;
mod commands_container_delete_purge;
mod commands_container_mutations;
mod commands_containers;
mod commands_containers_summary;
mod commands_doc_lifecycle;
mod commands_doc_mutations;
mod commands_doc_relink_restore;
mod commands_document_digests;
mod commands_document_purge;
mod commands_document_summaries;
mod commands_documents;
mod commands_enrolled_signer;
mod commands_held_places;
mod commands_item_window;
mod commands_leave_request_check;
mod commands_org;
mod commands_org_read_model;
mod commands_organization_check;
mod commands_params;
mod commands_pending_writes;
mod commands_projection;
mod commands_queries;
mod commands_query_scope;
mod commands_remote;
mod commands_remote_auth;
mod commands_remote_auth_devices;
mod commands_remote_auth_enroll;
mod commands_remote_auth_key;
mod commands_remote_auth_login;
mod commands_remote_auth_pairing;
mod commands_remote_auth_pairing_handoff;
mod commands_remote_auth_parse;
#[cfg(test)]
mod commands_remote_auth_parse_json;
mod commands_remote_auth_removal;
mod commands_remote_auth_scratch;
mod commands_remote_containers;
mod commands_remote_containers_parse;
mod commands_remote_containers_rotate;
mod commands_remote_dispatch;
mod commands_remote_enrollment_precommit;
mod commands_remote_org;
mod commands_remote_org_admission;
#[cfg(feature = "billing")]
mod commands_remote_org_billing;
mod commands_remote_org_group_keys;
mod commands_remote_org_groups;
mod commands_remote_org_groups_parse;
mod commands_remote_org_identity;
mod commands_remote_org_local;
mod commands_remote_org_mutations;
mod commands_remote_org_parse;
mod commands_remote_org_policy_persist;
mod commands_remote_org_remat;
mod commands_remote_org_remat_plan;
mod commands_remote_org_remat_targets;
mod commands_remote_org_stored_key;
mod commands_remote_recover_attachments;
mod commands_remote_reset;
mod commands_remote_root;
mod commands_remote_rotation_marker;
mod commands_remote_stepped_read;
mod commands_remote_tape_step;
#[cfg(test)]
mod commands_remote_test_json;
mod commands_search;
#[cfg(feature = "dev-services")]
mod commands_seed;
mod commands_session_root;
mod commands_sessions;
#[cfg(test)]
mod commands_sessions_encode;
mod commands_sessions_history;
mod commands_sessions_parse;
mod commands_slices;
#[cfg(test)]
mod commands_sync;
mod commands_sync_creds;
mod commands_thumbnails;
mod commands_verified_device_read;
mod commands_verified_read;
mod db_characteristics;
mod document_placements;
mod enrollment_retry;
/// Non-`wasm32` fuzzing and property-test facade over `sql_codec` / `sql_codec_host`.
#[cfg(all(not(target_arch = "wasm32"), feature = "test-support"))]
pub mod fuzz_codec;
/// Pure-Rust `EngineHostCallbacks` trait and `StoragePort`/`BlobStorePort` adapters.
pub mod host_bridge;
mod host_frame;
mod personal_org_rotation_retry;
mod proto_backup;
#[cfg(feature = "billing")]
mod proto_billing;
mod proto_blobs;
mod proto_containers;
mod proto_containers_mutations;
mod proto_containers_recovery;
/// Stateful binary Protobuf RPC dispatcher (`tearleads.engine.*`).
pub mod proto_dispatch;
mod proto_documents;
mod proto_documents_encode;
mod proto_documents_mutations;
mod proto_identity;
mod proto_org;
mod proto_org_encode;
mod proto_queries;
mod proto_queries_encode;
mod proto_remote;
mod proto_remote_auth;
mod proto_remote_auth_shared;
mod proto_remote_containers;
mod proto_remote_org;
mod proto_remote_org_groups;
mod proto_remote_org_shared;
mod proto_remote_root;
#[cfg_attr(not(feature = "dev-services"), path = "proto_remote_seed_off.rs")]
mod proto_remote_seed;
mod proto_sessions;
mod proto_slices;
mod proto_sync;
mod proto_sync_creds;
mod proto_sync_helpers;
mod proto_sync_status;
mod proto_system;
#[cfg(feature = "dev-services")]
mod proto_vfs;
mod read_transaction;
mod remote_operations;
mod remote_secrets;
mod remote_tape;
mod remote_tape_codec;
mod session_renewal;
/// Per-instance session state (installed blob key + persistent sync runtime).
pub mod session_state;
mod slice_dirty;
mod sql_codec;
#[cfg(any(test, all(not(target_arch = "wasm32"), feature = "test-support")))]
mod sql_codec_host;
mod step_http_port;
mod sync_background;
mod sync_cancelled_workflows;
mod sync_doc_lane;
mod sync_download_history;
mod sync_durable_recovery;
mod sync_effects;
mod sync_failed_tries;
mod sync_false_deletions;
mod sync_group_names;
mod sync_held_births;
mod sync_http_slots;
mod sync_intent_documents;
mod sync_intent_eligible;
mod sync_intent_lanes;
mod sync_intent_reconcile;
mod sync_intent_roots;
mod sync_intent_select;
mod sync_lanes;
mod sync_memberships;
mod sync_org_policy_warm;
mod sync_org_realtime;
mod sync_parent_lane_finish;
mod sync_realtime;
mod sync_refused_moves;
mod sync_refuted_roles;
mod sync_requeue;
mod sync_root_membership;
mod sync_root_refresh;
mod sync_root_refresh_runtime;
mod sync_runtime;
mod sync_runtime_events;
mod sync_signed_reads;
mod sync_state;
mod sync_step_lanes;
mod sync_step_setup;
mod sync_stored_device;
mod sync_workflow_codec;
#[cfg(any(target_arch = "wasm32", test))]
mod wasm_abi;

#[cfg(test)]
mod test_host;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_answered_workflows;
#[cfg(test)]
mod tests_backup_stream;
#[cfg(test)]
mod tests_child_projection_fixtures;
#[cfg(test)]
mod tests_container_cleanup;
#[cfg(test)]
mod tests_create_adoption_recovery;
#[cfg(test)]
mod tests_created_note_number;
#[cfg(test)]
mod tests_delete_cleanup;
#[cfg(test)]
mod tests_document_summaries;
#[cfg(test)]
mod tests_download_history;
#[cfg(test)]
mod tests_failed_folder_changes;
#[cfg(test)]
mod tests_false_deletions;
#[cfg(test)]
mod tests_foreign_doc_create;
#[cfg(test)]
mod tests_foreign_purge_proof;
#[cfg(test)]
mod tests_group_names_root;
#[cfg(test)]
mod tests_held_births;
#[cfg(test)]
mod tests_hidden_folder_repair;
#[cfg(test)]
mod tests_http_slot_races;
#[cfg(test)]
mod tests_http_slots;
#[cfg(test)]
mod tests_intent_replay_and_seed;
#[cfg(test)]
mod tests_intent_replay_extra;
#[cfg(test)]
mod tests_intent_replay_holds;
#[cfg(test)]
mod tests_intent_undo_after_send;
#[cfg(test)]
mod tests_intent_undo_folders;
#[cfg(test)]
mod tests_intent_undo_sync;
#[cfg(test)]
mod tests_leave_request_check;
#[cfg(test)]
mod tests_listed_name_twice;
#[cfg(test)]
mod tests_listed_roles;
#[cfg(test)]
mod tests_listed_roles_later;
#[cfg(test)]
mod tests_live_sync;
#[cfg(test)]
mod tests_live_sync_attach;
#[cfg(test)]
mod tests_live_sync_fixtures;
#[cfg(test)]
mod tests_moved_note_place;
#[cfg(test)]
mod tests_mutations;
#[cfg(test)]
mod tests_mutations_container;
#[cfg(test)]
mod tests_mutations_doc;
#[cfg(test)]
mod tests_open_note_unsaved_purge;
#[cfg(test)]
mod tests_overtaken_listing;
#[cfg(test)]
mod tests_owed_reads;
#[cfg(test)]
mod tests_paused_relink;
#[cfg(test)]
mod tests_pending_sync_cleanup;
#[cfg(test)]
mod tests_pending_sync_status;
#[cfg(test)]
mod tests_placement_cache_reconcile;
#[cfg(test)]
mod tests_projection;
#[cfg(test)]
mod tests_proto_backup;
#[cfg(test)]
mod tests_proto_billing;
#[cfg(test)]
mod tests_proto_blobs;
#[cfg(test)]
mod tests_proto_containers;
#[cfg(test)]
mod tests_proto_containers_delete;
#[cfg(test)]
mod tests_proto_dispatch;
#[cfg(test)]
mod tests_proto_documents;
#[cfg(test)]
mod tests_proto_org;
#[cfg(test)]
mod tests_proto_org_typed;
#[cfg(test)]
mod tests_proto_queries;
#[cfg(test)]
mod tests_proto_query_contacts;
#[cfg(test)]
mod tests_proto_query_digests;
#[cfg(test)]
mod tests_proto_query_lookup;
#[cfg(test)]
mod tests_proto_session_versions;
#[cfg(test)]
mod tests_proto_sessions;
#[cfg(test)]
mod tests_proto_slices;
#[cfg(test)]
mod tests_proto_sync_remote;
#[cfg(test)]
mod tests_proto_sync_unwrap;
#[cfg(all(test, feature = "dev-services"))]
mod tests_proto_vfs;
#[cfg(all(test, feature = "dev-services"))]
mod tests_proto_vfs_extra;
#[cfg(test)]
mod tests_query_edge_cases;
#[cfg(test)]
mod tests_query_ops;
#[cfg(test)]
mod tests_query_ops_extra;
#[cfg(test)]
mod tests_read_transaction;
#[cfg(test)]
mod tests_refused_edits;
#[cfg(test)]
mod tests_refused_move_circles;
#[cfg(test)]
mod tests_refused_move_guards;
#[cfg(test)]
mod tests_refused_move_wakes;
#[cfg(test)]
mod tests_refused_move_world;
#[cfg(test)]
mod tests_refused_moves;
#[cfg(test)]
mod tests_refused_roots;
#[cfg(test)]
mod tests_refuted_roles_recovery;
#[cfg(test)]
mod tests_remote;
#[cfg(test)]
mod tests_remote_auth_edge;
#[cfg(test)]
mod tests_remote_auth_ops;
#[cfg(test)]
mod tests_remote_auth_parse;
#[cfg(test)]
mod tests_remote_claims;
#[cfg(test)]
mod tests_remote_container_proto;
#[cfg(test)]
mod tests_remote_divergence;
#[cfg(test)]
mod tests_remote_enrolled_signer;
#[cfg(test)]
mod tests_remote_mutations_fixtures;
#[cfg(test)]
mod tests_remote_operations;
#[cfg(test)]
mod tests_remote_org_creation_tape;
#[cfg(test)]
mod tests_remote_org_groups;
#[cfg(test)]
mod tests_remote_org_history_page;
#[cfg(test)]
mod tests_remote_org_identities;
#[cfg(test)]
mod tests_remote_org_mutations;
#[cfg(test)]
mod tests_remote_org_ops;
#[cfg(test)]
mod tests_remote_org_proto;
#[cfg(test)]
mod tests_remote_org_proto_groups;
#[cfg(test)]
mod tests_remote_org_removed_device;
#[cfg(all(test, feature = "billing"))]
mod tests_remote_org_restore;
#[cfg(test)]
mod tests_remote_pairing_fixtures;
#[cfg(test)]
mod tests_remote_pairing_recovery;
#[cfg(test)]
mod tests_remote_purge;
#[cfg(test)]
mod tests_remote_purge_continuation;
#[cfg(test)]
mod tests_remote_purge_fixtures;
#[cfg(test)]
mod tests_remote_purge_meanwhile;
#[cfg(test)]
mod tests_remote_purge_menu_placement;
#[cfg(test)]
mod tests_remote_purge_placement;
#[cfg(test)]
mod tests_remote_purge_time;
#[cfg(test)]
mod tests_remote_purge_unlinks;
#[cfg(test)]
mod tests_remote_purge_unsent;
#[cfg(test)]
mod tests_remote_reset;
#[cfg(test)]
mod tests_remote_roster_rotation;
#[cfg(test)]
mod tests_remote_unanswered_enrollment;
#[cfg(test)]
mod tests_remote_unanswered_recovery;
#[cfg(test)]
mod tests_remote_unanswered_rotation;
#[cfg(test)]
mod tests_replay_guards;
#[cfg(test)]
mod tests_root_membership;
#[cfg(test)]
mod tests_root_membership_sweep;
#[cfg(test)]
mod tests_root_refresh_roles;
#[cfg(test)]
mod tests_security;
#[cfg(all(test, feature = "dev-services"))]
mod tests_seed_contacts_slot;
#[cfg(all(test, feature = "dev-services"))]
mod tests_seed_local;
#[cfg(test)]
mod tests_session_renewal;
#[cfg(test)]
mod tests_session_renewal_machine;
#[cfg(test)]
mod tests_session_root;
#[cfg(test)]
mod tests_session_root_answers;
#[cfg(test)]
mod tests_session_root_policies;
#[cfg(test)]
mod tests_sessions;
#[cfg(test)]
mod tests_sessions_guards;
#[cfg(test)]
mod tests_sessions_sync;
#[cfg(test)]
mod tests_slices;
#[cfg(test)]
mod tests_sql_codec;
#[cfg(test)]
mod tests_sql_codec_vectors;
#[cfg(test)]
mod tests_sync;
#[cfg(test)]
mod tests_sync_credentials_device;
#[cfg(test)]
mod tests_sync_recovery_regression;
#[cfg(test)]
mod tests_sync_transport;
#[cfg(test)]
mod tests_sync_workflows;
#[cfg(test)]
mod tests_system_slot_fold;
#[cfg(test)]
mod tests_unfiled_documents;
#[cfg(test)]
mod tests_wave8b_runtime;
#[cfg(test)]
mod tests_workflows;

#[cfg(test)]
pub use commands::{dispatch_engine_command, dispatch_engine_command_with_state};
pub use host_bridge::EngineHostCallbacks;
pub use proto_dispatch::{
    ENGINE_METHOD_PREFIX, dispatch_engine_proto_owned_with_state, dispatch_engine_proto_with_state,
};
pub use session_state::WasmEngineState;

// Reference `log` / `tracing` on `wasm32` only so Cargo strips release-mode
// `loro-internal` diagnostic callsites (`release_max_level_off`) in the WASM
// bundle without affecting native or CLI release diagnostics or tripping
// `unused_crate_dependencies`.
#[cfg(target_arch = "wasm32")]
const _: log::LevelFilter = log::STATIC_MAX_LEVEL;
#[cfg(target_arch = "wasm32")]
const _: tracing::level_filters::LevelFilter = tracing::level_filters::STATIC_MAX_LEVEL;

#[cfg(target_arch = "wasm32")]
pub use wasm_abi::{
    tearleads_engine_alloc, tearleads_engine_free, tearleads_engine_proto_call,
    tearleads_engine_result_len, tearleads_engine_version_len, tearleads_engine_version_ptr,
};
