//! Container mutation authoring, HTTP submission, standalone parent-first
//! ancestor KEK repair, carried descendant rekey planning, and atomic SQLite
//! persistence (`packages/client-sdk/src/workflows/containers/` parity).

/// Savepoint-atomic SQLite persistence for verified mutation acknowledgements.
pub mod ack_persist;
/// Cryptographic correlation of server mutation, rotation, create, and recite acks.
pub mod ack_verify;
/// Standalone parent-first ancestor KEK repair (`shareAncestorRepair.ts` parity).
pub mod ancestor_repair;
/// Access event ML-DSA-87 signing and canonical manifest derivation via `tearleads-core`.
pub mod author;
pub(in crate::sync::mutations) mod codec {
    #[path = "ack_parse.rs"]
    pub(in crate::sync::mutations) mod ack_parse;
    #[path = "author_wire.rs"]
    pub(in crate::sync::mutations) mod author_wire;
    #[cfg(test)]
    #[path = "codec_tests.rs"]
    mod codec_tests;
    #[path = "plan_parse.rs"]
    pub(in crate::sync::mutations) mod plan_parse;
    #[path = "plan_wire.rs"]
    pub(in crate::sync::mutations) mod plan_wire;
    #[path = "workflows_parse.rs"]
    pub(in crate::sync::mutations) mod workflows_parse;
    #[path = "wraps_parse.rs"]
    pub(in crate::sync::mutations) mod wraps_parse;
}
mod carried_rekey_parse;
/// Carried descendant rekey staging wire helpers, bounded chunking, and ack matching.
pub mod carried_rekey_stages;
/// Shared `principal_policy` carried-rekey staging driver and partitioning helpers.
pub mod carried_rekey_stages_policy;
pub(crate) mod carried_rekey_stages_submit;
mod carried_rekey_stages_wire;
/// Carried descendant rekey planning and `409` resubmission (`carriedDescendantRekeys.ts` parity).
pub mod carried_rekeys;
/// `container.create` local-intent replay with `#3950` adoption and `#3946` slot holds.
pub mod create_adoption;
mod create_adoption_verify;
/// Remote and local container deletion, subtree purge, and Trash emptying.
pub mod delete_container;
mod delete_container_local;
mod delete_container_remote;
mod delete_container_unlink;
#[cfg(test)]
mod lean_lineage_vectors;
/// `container.move` local-intent replay with structural refusal reversion.
pub mod move_intent_replay;
mod plan_create;
mod plan_create_assemble;
mod plan_delete;
mod plan_document;
pub(crate) mod plan_helpers;
mod plan_kek_rotate;
mod plan_move_recite;
mod plan_rekey;
mod plan_revoke;
mod plan_share;
mod plan_sign;
mod projection_citations;
mod projection_replay;
pub(in crate::sync) mod projection_signers;
/// Cryptographic verification of container and document writer projections.
pub(super) mod projection_verify;
mod projection_verify_deletion;
pub(in crate::sync) mod projection_verify_doc;
mod projection_verify_doc_chain;
pub(in crate::sync) mod projection_verify_doc_changes;
pub(in crate::sync) mod projection_verify_doc_key;
mod purge_limits;
pub(in crate::sync) mod stale_document_folders;
/// Which folders of a path need a new key before anything is sealed below them.
pub mod stale_levels;
mod verified_projection;
/// Wire constants, acknowledgement structs, and `409` conflict parsers.
pub mod wire_types;
/// Imperative HTTP + SQLite container create/share/rekey/revoke workflows.
pub mod workflows;
mod workflows_context;
mod workflows_create;
mod workflows_delete;
#[cfg(test)]
mod workflows_delete_tests;
mod workflows_move;
/// Imperative HTTP + SQLite container move, replay-move, and recite workflows.
pub mod workflows_move_recite;
mod workflows_recite_pinned;
/// Recipient KEK wrapping, KEK path unwrapping, and author path access verification.
pub mod wraps;
mod wraps_access;

pub use self::ack_persist::{
    persist_acknowledged_container_create_atomically,
    persist_acknowledged_container_mutations_atomically,
    persist_acknowledged_container_recite_atomically,
};
pub use self::ack_verify::{
    match_acknowledged_mutations_by_container_id, parse_and_verify_container_create_ack,
    parse_and_verify_container_mutation_ack, parse_and_verify_container_recite_ack,
    parse_and_verify_container_rotation_ack,
};
pub(crate) use self::ancestor_repair::projection_for_wrapping;
pub use self::ancestor_repair::{
    carries_direct_grant, projection_with_current_ancestors, repair_document_ancestors_standalone,
};
pub use self::author::{
    AccessEventSignInput, AccessEventSigner, ContainerDirectGrantInput, ContainerMutationAuthor,
    DerivedAccessManifestResult, GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead,
    SignedAccessEventResult, UserEncryptionTarget, build_container_key_epoch_json,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
    sign_access_event, sign_access_event_as,
};
pub use self::carried_rekey_stages::{
    CARRIED_REKEY_STAGE_CHUNK_MAX_BYTES, CARRIED_REKEY_STAGE_INLINE_MAX_BYTES,
    CarriedRekeyStageConflict, CarriedRekeyStageStatus, CarriedRekeyStageTarget,
    MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS, abandon_carried_rekey_stage_best_effort,
    build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
    chunk_staged_carried_rekeys_with_limits, open_carried_rekey_stage,
    parse_carried_rekey_stage_conflict, parse_carried_rekey_stage_status,
    should_stage_carried_rekeys, should_stage_carried_rekeys_with_limits,
    upload_carried_rekey_stage_chunks,
};
pub use self::carried_rekeys::{
    SubmittedContainerRotation, VerifiedWriterProjection, ancestor_projection,
    check_served_descendant_placement, check_unread_people_of_folders, outdated_folder_above,
    path_container_ids, plan_carried_descendant_rekeys, rebase_container_writer_projection,
    submit_rotation_carrying_descendants,
};
pub use self::codec::ack_parse::{
    ContainerMutationAckSliceWire, ContainerMutationAckWire, MetadataDocumentBundleWire,
};
pub use self::codec::wraps_parse::ContainerProjectionSliceWire;
pub use self::create_adoption::{ContainerCreateReplayOutcome, replay_container_create_intent};
pub use self::delete_container::{
    DeleteContainerOutcome, DeleteContainerTarget, PurgeContainerOutcome,
    collect_subtree_containers_leaf_first, delete_container_on_server, delete_local_only_container,
    ensure_container_locally_empty, is_trash_container, purge_container_tree_local,
    purge_container_tree_remote, purge_local_document_rows, selection_for_remote_purge,
};
pub(super) use self::delete_container_local::is_trash_slot;
pub(in crate::sync) use self::delete_container_local::local_container_content;
pub use self::move_intent_replay::{ContainerMoveReplayOutcome, replay_container_move_intent};
pub use self::plan_create::{ChildContainerCreateInput, ContainerCreatePlan};
#[cfg(test)]
pub(crate) use self::plan_create::{
    build_child_container_create_plan, build_root_container_create_plan,
};
pub use self::plan_document::DocumentCreatePlan;
#[cfg(test)]
pub(crate) use self::plan_document::build_metadata_document_create_plan;
pub(crate) use self::plan_document::build_new_document_plan;
#[cfg(test)]
pub(crate) use self::plan_move_recite::build_container_move_plan;
pub use self::plan_move_recite::{AppliedContainerMove, ContainerRecitePlan, MovePlanOutcome};
pub use self::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, build_container_rekey_plan,
    speculative_projection_from_rotation_plan,
};
pub use self::plan_revoke::build_container_revoke_plan;
pub use self::plan_share::{
    ContainerSharePlan, ContainerSharePlanInput, ContainerShareRecipient,
    build_container_share_plan,
};
pub use self::purge_limits::purge_request_limit;
pub(crate) use self::wire_types::is_stage_overtaken_conflict;
pub(crate) use self::workflows_context::query_single_container_projection;
pub use crate::sync::transport::lane_ports::{PortTypes, Ports, SyncLanePorts};
// Checks signatures only. Callers outside `sync` get
// `step_projection_checkpoints::accept_container_projection` instead.
#[cfg(test)]
pub(crate) use self::projection_verify::verify_container_writer_projection;
pub use self::projection_verify::{
    ContainerProjectionWire, DocumentProjectionWire, is_missing_projection_signer,
    missing_projection_signer, verify_document_writer_projection,
};
pub(crate) use self::wire_types::is_forbidden_error;
pub use self::wire_types::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED,
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, CODE_CONTAINER_MANIFEST_ALREADY_EXISTS,
    CODE_CONTAINER_MUTATION_STATE_STALE, CODE_CONTAINER_PATH_TOO_DEEP,
    CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED, ContainerCreateWithMetadataAck,
    ContainerHeadAck, ContainerMutationAck, ContainerMutationKekAck, ContainerMutationPlanHead,
    ContainerRotationAck, MAX_CONTAINER_PATH_LENGTH, MAX_CONTAINER_RECITATION_EPOCH,
    MAX_INLINE_CONTAINER_REKEYS, MAX_RECITES_PER_PASS, MAX_ROTATION_CONTAINER_REKEYS,
    MAX_STAGED_CARRIED_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
    classify_container_mutation_http_error, is_retryable_stage_conflict, is_retryable_stage_status,
    parse_descendant_rekeys_required,
};
pub use self::workflows::{
    ContainerMutationContext, CreateContainerSpec, CreatedContainerResult, RotatedContainerResult,
    create_container, rekey_container, revoke_container, share_container,
};
pub use self::workflows_move_recite::{
    MoveMode, MovedContainerOutcome, move_container, recite_container, recite_held_descendants,
    recite_held_pinned_descendants, recite_pinned_descendants_best_effort, rotation_changed_ids,
};
pub use self::workflows_recite_pinned::PinnedReciteScope;
pub use self::wraps::{
    CallerUnwrapKeys, ParentContainerWrapTarget, assert_author_access_on_projection,
    assert_parent_public_key_matches_held_kek, build_container_group_wrap,
    build_container_parent_wrap, build_container_user_wrap, collect_signed_history_epoch_ids,
    unwrap_container_kek_path_for_mutation,
};
