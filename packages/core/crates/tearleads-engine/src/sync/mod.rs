//! Target-neutral imperative sync engine primitives over `tearleads-client`
//! I/O ports (`StoragePort`, `HttpPort`, `WebSocketPort`, `ClockPort`,
//! `RngPort`, `BulkCryptoPort`) and `tearleads-core` keying/PQC verifiers.

/// Attachment blob v2 encryption, multipart staging, binding/detach, and hydration.
pub mod attachments;
/// Zero-cost borrowed ID and cryptographic hash newtypes shared across sync modules.
pub mod ids;
/// Container mutation workflows, ancestor KEK repair, and carried descendant rekeys.
pub mod mutations;
/// Writer-projection batch queries and KEK/DEK log pagination.
pub mod projections;

mod crawl;
mod deletions;
mod documents;
mod folders;
mod keys;
mod placements;
mod proj;
pub(crate) mod provenance;
mod runner;
mod steps;
mod transport;
mod trust;

#[cfg(test)]
pub(crate) use self::crawl::refuted_roles_tests;
pub(crate) use self::crawl::{cited_paths, containers_wire};
pub use self::crawl::{container_restorations, containers, local_root_reconcile, refused_moves};
pub use self::deletions::{purge, purge_placement, purge_run, purge_selection};
pub(crate) use self::documents::document_seal::UpdateSeal;
pub(crate) use self::documents::document_stale_heal;
pub(crate) use self::documents::document_stale_heal_seal::extract_doc_org_id;
pub use self::documents::{
    adopt_decisions, current_folder, document_attribution, document_link_set,
    document_loro_isolation, document_pull, document_push, document_sync_wire, document_write,
    peer_claim, peer_rebase, tail_settlement,
};
pub(crate) use self::folders::folder_group_keys;
pub use self::folders::folder_key_currency;
#[cfg(test)]
pub(crate) use self::keys::crypto_dek_seal;
pub(crate) use self::keys::crypto_kek_seal;
pub use self::keys::{
    crypto, crypto_blobs, crypto_dek, crypto_dek_wrap, crypto_kek, crypto_kek_wrap, crypto_records,
};
pub(crate) use self::keys::{epoch_keys, sealing};
pub use self::placements::held_placements;
pub(crate) use self::proj::projections_verify;
pub use self::proj::{projections_logs, projections_wire};
pub use self::runner::executor;
pub(crate) use self::runner::executor_doc_purge::{pull_frontier_expectations, read_bundle_epoch};
pub(crate) use self::runner::{executor_peer_warmup, executor_trust};
pub use self::steps::attach::{step_attach, step_attach_recover};
pub(crate) use self::steps::doc::step_doc_pull_dek::unwrap_current_projection_dek;
pub use self::steps::doc::{step_doc, step_doc_verify};
pub(crate) use self::steps::policy::step_projection::FetchVerifiedProjectionStep;
pub use self::steps::policy::{step_projection_checkpoints, step_self_keys};
pub(crate) use self::steps::repair::step_recipient_refresh;
#[cfg(test)]
pub(crate) use self::steps::repair::{
    step_left_out_folder_fixtures, step_recipient_refresh_fixtures,
};
pub use self::steps::step_http;
pub(crate) use self::transport::manifest_epoch;
pub use self::transport::{
    coordinator, coordinator_lanes, error, false_deletions, http, http_preparation, realtime,
    remote_reset, signed_reads, verified_read, ws_codec,
};
pub use self::trust::{
    auth, device_chain, device_chain_history, principal_sync, recipient_checkpoints, session_root,
    transparency_gate, user_identity_step,
};
pub(crate) use self::trust::{
    device_chain_step, device_keys, named_identity, root_founders, vouched_users,
};
#[cfg(test)]
pub(crate) use self::trust::{held_people_fixtures, recite_test_fixtures, unread_people_tests};

pub(crate) use self::crawl::containers::container_roles::{
    confirm_signed_container, parse_signed_container_state,
};
#[cfg(test)]
pub(crate) use self::crawl::refused_folder::explain_refused_folder;
pub(crate) use self::deletions::purge_claim::fetch_and_commit_claim_warming;
pub(crate) use self::deletions::purge_types::FetchPurgeClaimContext;
pub use self::documents::record_writer::{
    RecordWriter, RecordWriterScope, derive_record_peer_id, resolve_record_writer_for_signer,
};
pub(crate) use self::documents::record_writer::{
    draw_new_row_salt, new_record_writer, resolve_record_writer,
};
pub(crate) use self::runner::executor_authz::build_document_write_authorizations_for_updates;
pub use self::runner::executor_chains::TrustedUserChainHistory;
pub(crate) use self::runner::executor_chains::register_synced_chain_signers;
#[cfg(test)]
pub(crate) use self::runner::executor_keys::persist_verified_container_path_checkpoints;
pub(crate) use self::runner::executor_peer_collect::{
    collect_missing_projection_signer_users, collect_missing_update_signer_users,
};
pub use self::runner::executor_workflows::{
    ContainerUnwrapRequest, CreateDocumentInContainerInput, DocumentSyncPassOutcome,
    DocumentSyncPrefetchOptions, FetchPurgeProofSpec, PromoteLocalDocumentParams,
    VerifyDocumentHistoryParams,
};
pub(crate) use self::runner::parse::HistoricalContentKeyBundlesRef;
pub use self::runner::parse::PolicyBundleWireRef;
pub(crate) use self::steps::doc::step_doc_finalize::carry_or_merge_doc_edits;
pub use self::steps::repair::step_recipient_refresh::{MutationPorts, RecipientReads};
pub use self::transport::error::{OwnDeviceFault, STEP_HTTP_YIELD_MARKER, SyncError};
pub(crate) use self::transport::hex_digest::{decode_sha256_hex, hex_nibble};
pub use self::transport::hex_digest::{hex_lower, is_sha256_hex};
pub(crate) use self::transport::primitives::{
    MAX_SAFE_JS_INTEGER, artifact_undefined, opt_artifact, validate_path_segment,
};
pub use self::transport::primitives::{artifact_from_json, f64_to_u64, verify_obligations};
pub use self::transport::writer_key_map::WriterKeyMap;
pub use self::trust::device_chain_warmup::{
    ProjectionSignerWarmup, ProjectionWireSlice, warm_missing_projection_device_signers_for_org,
};
pub(crate) use self::trust::device_chain_warmup::{
    warm_missing_projection_device_signers, warm_pinned_users_device_signers_for_org,
};
pub(crate) use self::trust::organization_admins::VerifiedAdminsAuthorityToken;
pub use self::trust::organization_admins::{OrganizationAdmins, VerifiedPolicyBundleRef};
pub(crate) use self::trust::parse::principal_policy_wire::{
    checkpoint_pin_to_json, signers_to_json,
};
pub use self::trust::people_with_newer_keys::MAX_WORKFLOW_HTTP_STEPS;
pub use self::trust::principal_sync_fetch::{
    PrincipalPolicyResolveSyncRequest, sync_principal_policy_with_authority_and_resolver,
};
pub use self::trust::served_organization::{ServedProjectionRef, check_known_organization};

#[cfg(test)]
pub(crate) mod tests;
