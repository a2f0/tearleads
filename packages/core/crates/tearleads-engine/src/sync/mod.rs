//! Target-neutral imperative sync engine primitives over `tearleads-client`
//! I/O ports (`StoragePort`, `HttpPort`, `WebSocketPort`, `ClockPort`,
//! `RngPort`, `BulkCryptoPort`) and `tearleads-core` keying/PQC verifiers.

/// Pure decision functions for create adoption, link deltas, and system-slot folding.
pub mod adopt_decisions;
/// Attachment blob v2 encryption, multipart staging, binding/detach, and hydration.
pub mod attachments;
/// Challenge-response authentication and immutable user-identity pinning.
pub mod auth;
/// Cited container-path reconstruction from signed `dependencyManifestHashes`.
pub mod cited_paths;
mod cited_paths_floors;
#[cfg(test)]
mod cited_paths_rollback_tests;
#[cfg(test)]
mod cited_paths_tests;
mod container_path_access;
/// Container parent-lane and document-lane discovery crawlers.
pub mod containers;
mod containers_apply;
mod containers_docs;
mod containers_fence;
mod containers_membership;
mod containers_root_crawl;
mod containers_types;
/// Wire types and batched HTTP queries for container/document discovery lanes.
pub mod containers_wire;
#[cfg(test)]
mod content_key_authority_tests;
#[cfg(test)]
mod content_key_rotation_tests;
#[cfg(test)]
mod content_key_signer_device;
#[cfg(test)]
mod content_key_signer_fixture;
#[cfg(test)]
mod content_key_signer_folder;
#[cfg(test)]
mod content_key_signer_tests;
/// Top-level imperative sync engine coordinator (`SyncEngine`).
pub mod coordinator;
mod coordinator_exec;
/// Deterministic lane scheduler enforcing `SyncLaneConcurrency.tla`.
pub mod coordinator_lanes;
mod coordinator_lanes_batch;
mod coordinator_step;
mod coordinator_types;
/// Auth challenge signing and user key-epoch / sealed-user-keyring crypto.
pub mod crypto;
/// Attachment blob v2 chunked AEAD framing and RFC 1321 MD5 (`Content-MD5`).
pub mod crypto_blobs;
/// Document DEK commitments, sealed DEK keyrings, and DEK predecessor bridges.
pub mod crypto_dek;
/// Document DEK keyring and predecessor bridge sealing.
pub mod crypto_dek_seal;
/// Document DEK ML-KEM wrapping, writer-signed bundle authoring, and canonical hashing.
pub mod crypto_dek_wrap;
/// Container KEK ML-KEM wrapping, sealed KEK keyrings, and predecessor bridges.
pub mod crypto_kek;
/// Container KEK keyring & bridge sealing and `keyringEntriesOverride` lineage validation.
pub mod crypto_kek_seal;
/// Container KEK recipient wrapping/unwrapping and canonical KEK part hashing.
pub mod crypto_kek_wrap;
/// Document Loro update record AEAD encryption and decryption.
pub mod crypto_records;
/// User device-chain verification, anti-rollback checkpointing, and key-epoch recovery.
pub mod device_chain;
/// In-memory verified device-chain history (`ChainHistory`) and unpinned identity validation.
pub mod device_chain_history;
pub(crate) mod device_chain_step;
mod device_chain_warmup;
pub use device_chain_warmup::warm_missing_projection_device_signers;
pub(crate) mod device_keys;
/// Document link-set mutations (`POST /documents/{id}/link` and `/unlink`) and placement replay.
pub mod document_link_set;
mod document_link_set_authority;
#[cfg(test)]
mod document_link_set_authority_tests;
mod document_link_set_blobs;
mod document_link_set_bundle;
mod document_link_set_helpers;
mod document_link_set_load;
/// Batched & single document pull, committed-DEK decryption, void judgement, and materialization.
pub mod document_pull;
mod document_pull_judge;
/// Outgoing queue push, settlement, and 409 conflict handling.
pub mod document_push;
mod document_push_seed;
mod document_queue_merge;
/// Stale document content-key bundle heal and automatic ancestor KEK repair push coordination.
pub mod document_stale_heal;
mod document_stale_heal_seal;
mod document_stale_heal_support;
mod document_sync_types;
/// Wire types and strict validators for document sync requests, responses, and 409 conflicts.
pub mod document_sync_wire;
/// `WriteHeader` ML-DSA-87 signing and `POST /documents` creation ack validation.
pub mod document_write;
/// Structured sync error taxonomy.
pub mod error;
/// Production [`coordinator::SyncLaneExecutor`] (`DefaultSyncLaneExecutor`) over real ports.
pub mod executor;
mod executor_attach;
mod executor_attach_detach;
mod executor_authz;
mod executor_cache_eviction;
mod executor_caches;
#[cfg(test)]
mod executor_chain_tests;
mod executor_chains;
mod executor_chains_merge;
mod executor_doc;
mod executor_doc_adopt;
mod executor_doc_adopt_cleanup;
mod executor_doc_adopt_move;
#[cfg(test)]
mod executor_doc_adopt_park_tests;
#[cfg(test)]
mod executor_doc_adopt_placement_tests;
#[cfg(test)]
mod executor_doc_adopt_sync_tests;
#[cfg(test)]
mod executor_doc_adopt_tests;
mod executor_doc_ops;
mod executor_doc_promote;
mod executor_doc_pull;
mod executor_doc_purge;
#[cfg(test)]
mod executor_group_warmup_tests;
mod executor_keys;
mod executor_peer_collect;
mod executor_peer_warmup;
#[cfg(test)]
mod executor_policy_detach_tests;
mod executor_principal_signers;
mod executor_principals;
#[cfg(test)]
mod executor_recovery_tests;
#[cfg(test)]
mod executor_tests;
pub(crate) mod executor_trust;
mod executor_types;
mod executor_workflows;
/// Whether a folder has the current key of every group it is shared with.
pub mod folder_group_keys;
mod group_owners;
#[cfg(test)]
mod group_owners_tests;
/// Typed HTTP transport with Bearer auth, API version tracking, and `202` prep retry.
pub mod http;
/// When a preparation-pending answer is asked for again.
pub mod http_preparation;
mod http_session;
#[cfg(test)]
mod listed_epoch_tests;
mod listing_reads;
#[cfg(test)]
mod listing_reads_tests;
/// Cryptographically verified local-only root and system container reconciliation.
pub mod local_root_reconcile;
mod local_root_reconcile_fold;
pub(crate) mod manifest_epoch;
/// Container mutation workflows, ancestor KEK repair, and carried descendant rekeys.
pub mod mutations;
mod organization_admins;
#[cfg(test)]
mod organization_admins_directory_tests;
#[cfg(test)]
mod organization_admins_folder_fixtures;
#[cfg(test)]
mod organization_admins_folder_tests;
#[cfg(test)]
mod organization_admins_other_org_tests;
#[cfg(test)]
mod organization_admins_tests;
mod origin;
/// 409 peer-refusal rebase and relay planner (`PeerOwnership.tla`).
pub mod peer_rebase;
/// Principal policy bundle sync, signature verification, and monotonic checkpointing.
pub mod principal_sync;
mod principal_sync_fetch;
#[cfg(test)]
mod projection_cache_stale_tests;
#[cfg(test)]
mod projection_verify_doc_chain_tests;
/// Writer-projection batch queries and KEK/DEK log pagination.
pub mod projections;
mod projections_citations;
/// Wrap-backstop historical KEK/DEK recovery from keyrings, bridges, and retained wraps.
pub mod projections_logs;
/// Cryptographic verification of container/document manifest and content-key bundles.
pub mod projections_verify;
/// Wire bundle completion, citation digests, held-citation cache, and batch decoders.
pub mod projections_wire;
/// Verified document purge proof fetching, cryptographic verification, and terminal teardown.
pub mod purge;
/// Checks that a document is still where the user chose to delete it.
pub mod purge_placement;
/// Realtime `/events` WebSocket controller enforcing `ContainerInterest.tla` and `RestartProbeConvergence.tla`.
pub mod realtime;
mod realtime_hints;
mod realtime_interest;
pub mod recipient_checkpoints;
#[cfg(test)]
mod recipient_checkpoints_tests;
/// Atomic local SQLite remote-sync reset and purged personal-org replacement rebind.
pub mod remote_reset;
mod remote_reset_clear;
mod remote_reset_plans;
mod remote_reset_remap;
mod remote_reset_scope;
mod served_organization;
#[cfg(test)]
mod served_organization_link_tests;
#[cfg(test)]
mod served_organization_rule_tests;
#[cfg(test)]
mod served_organization_tests;
/// Resumable step-phase state machine for `AttachmentSync`.
pub mod step_attach;
mod step_attach_bind;
mod step_attach_detach;
mod step_attach_hydrate;
mod step_attach_hydrate_download;
#[cfg(test)]
mod step_attach_local_file_tests;
/// Resumable step-phase state machine for detached attachment grace-period recovery.
pub mod step_attach_recover;
mod step_attach_recover_candidate;
mod step_attach_recover_support;
#[cfg(test)]
mod step_attach_recover_tests;
mod step_attach_stage;
mod step_attach_upload;
mod step_attach_upload_retry;
/// Resumable step-phase state machine for `DocumentSync`.
pub mod step_doc;
mod step_doc_finalize;
mod step_doc_key_trust;
mod step_doc_pull;
mod step_doc_pull_apply;
mod step_doc_pull_dek;
mod step_doc_purge;
mod step_doc_push;
mod step_doc_settle;
/// Resumable read-only raw signed-history verification step machine.
pub mod step_doc_verify;
/// Target-neutral HTTP builders and progress types for resumable sync step machines.
pub mod step_http;
mod step_key_logs;
#[cfg(test)]
mod step_machine_attach_security_tests;
#[cfg(test)]
mod step_machine_detach_policy_security_tests;
#[cfg(test)]
mod step_machine_http_tests;
#[cfg(test)]
mod step_machine_repair_fixture;
#[cfg(test)]
mod step_machine_repair_fixture_levels;
#[cfg(test)]
mod step_machine_repair_tests;
#[cfg(test)]
mod step_machine_tests;
mod step_policy_warmup;
mod step_policy_warmup_authority;
mod step_policy_warmup_pages;
#[cfg(test)]
mod step_policy_warmup_pages_tests;
mod step_policy_warmup_verify;
mod step_projection;
/// Monotonic projection checkpoint enforcement and security incident recording.
pub mod step_projection_checkpoints;
mod step_projection_codec;
#[cfg(test)]
mod step_projection_race_tests;
pub(crate) mod step_recipient_refresh;
#[cfg(test)]
mod step_recipient_refresh_fixtures;
#[cfg(test)]
mod step_recipient_refresh_replay_tests;
#[cfg(test)]
mod step_recipient_refresh_tests;
#[cfg(test)]
mod step_recipient_refresh_user_tests;
mod step_repair;
mod step_repair_carried;
#[cfg(test)]
mod step_repair_overtaken_tests;
mod step_repair_post;
#[cfg(test)]
mod step_repair_stale_tests;
/// Mid-session self device-chain and key-epoch refresh sub-machine.
pub mod step_self_keys;
#[cfg(test)]
mod step_self_keys_tests;
/// Document history reconstruction, deferred-tail CAS compaction, and 409 peer-refusal rebase.
pub mod tail_settlement;
/// Resumable verified fetch and pin of a user's root identity.
pub mod user_identity_step;
/// Resumable verified reads shared by blocking and step-driven hosts.
pub mod verified_read;
#[cfg(test)]
mod wave8b_more_tests;
#[cfg(test)]
mod wave8b_policy_tests;
#[cfg(test)]
mod wave8b_protocol_tests;
#[cfg(test)]
mod wave8b_security_tests;
/// Realtime `/events` WebSocket ticket resolution and control/invalidation codec.
pub mod ws_codec;

use serde_json::Value;
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::keying::{KeyingRefusal, Obligations};
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_proto::v1::{ArtifactJson, JsValueKind, JsValueNote};

pub use self::error::SyncError;
mod writer_key_map;
pub use self::executor_authz::build_document_write_authorizations_for_updates;
pub(crate) use self::executor_authz::{
    build_optional_policies, extract_verified_container_path_json,
};
pub use self::executor_chains::{TrustedUserChainHistory, register_synced_chain_signers};
pub use self::executor_doc_pull::derive_record_peer_id;
pub use self::executor_principal_signers::resolve_policy_signers_for_bundle;
pub use self::executor_workflows::{DocumentSyncPassOutcome, DocumentSyncPrefetchOptions};
pub use self::principal_sync_fetch::{
    PrincipalPolicyResolveSyncRequest, sync_principal_policy_with_resolver,
};
pub use self::step_recipient_refresh::{MutationPorts, RecipientReads};
pub use self::writer_key_map::{WriterKeyMap, WriterKeyMapIter};

/// Verifies every [`tearleads_core::keying::SignatureObligation`] in order
/// using ML-DSA-87 (empty context `&[]`), returning the first failing
/// obligation's [`KeyingRefusal`].
///
/// Mirrors `settleKeyingOutcome` in `@tearleads/crypto`: no verified artifact
/// returned by a `tearleads-core` verifier may be trusted until this succeeds.
///
/// # Errors
/// Returns [`SyncError::Keying`] with the exact refusal of the first invalid
/// signature.
pub fn verify_obligations(obligations: &Obligations) -> Result<(), SyncError> {
    for obligation in obligations.as_slice() {
        let valid = ml_dsa87_verify(
            &obligation.signature,
            &obligation.message,
            &obligation.public_key,
            &[],
        );
        if !valid {
            return Err(SyncError::Keying(obligation.failure.clone()));
        }
    }
    Ok(())
}

/// Converts a parsed `serde_json::Value` into a canonical [`ArtifactJson`] ready
/// for [`tearleads_core::keying::read_artifact`] / `read_artifacts`.
///
/// Note: because `value` is already parsed into `serde_json::Value`, duplicate
/// object keys in raw JSON wire text were collapsed during JSON decoding; this
/// helper enforces canonical serialization (key ordering, numbers, depth).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if serialization fails or [`SyncError::Keying`]
/// if the canonical JSON serializer rejects the value.
#[inline(never)]
pub fn artifact_from_json(value: &Value) -> Result<ArtifactJson, SyncError> {
    let raw = serde_json::to_string(value)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize JSON artifact: {err}")))?;
    let canonical = canonicalize_json(&raw).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            tearleads_core::keying::KeyingVerificationCode::InvalidShape,
            err.to_string(),
        ))
    })?;
    Ok(ArtifactJson {
        json: canonical,
        notes: Vec::new(),
    })
}

/// Constructs an [`ArtifactJson`] whose root reads as JavaScript `undefined`.
#[inline(never)]
#[must_use]
pub(crate) fn artifact_undefined() -> ArtifactJson {
    ArtifactJson {
        json: "null".to_owned(),
        notes: vec![JsValueNote {
            path: Vec::new(),
            kind: JsValueKind::Undefined as i32,
            utf16: Vec::new(),
        }],
    }
}

/// Encodes `bytes` as lowercase hexadecimal.
#[inline(never)]
#[must_use]
pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        let hi = usize::from(byte >> 4);
        let lo = usize::from(byte & 0x0f);
        if let (Some(&h), Some(&l)) = (HEX.get(hi), HEX.get(lo)) {
            out.push(char::from(h));
            out.push(char::from(l));
        }
    }
    out
}

/// Returns `true` iff `value` is a 64-character lowercase SHA-256 hex digest.
#[inline(never)]
#[must_use]
pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Decodes a 64-character lowercase hex digest into 32 raw bytes.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when `hex` is not 64 lowercase hex characters.
#[inline(never)]
pub fn decode_sha256_hex(hex: &str) -> Result<[u8; 32], SyncError> {
    if !is_sha256_hex(hex) {
        return Err(SyncError::crypto(
            "expected 64-character lowercase hex digest",
        ));
    }
    let mut out = [0_u8; 32];
    let bytes = hex.as_bytes();
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(*bytes.get(idx * 2).unwrap_or(&0))?;
        let lo = hex_nibble(*bytes.get(idx * 2 + 1).unwrap_or(&0))?;
        *slot = (hi << 4) | lo;
    }
    Ok(out)
}

/// Maximum exact integer representable in JavaScript IEEE-754 `number` (`2^53 - 1`).
pub const MAX_SAFE_JS_INTEGER: u64 = (1_u64 << 53) - 1;

/// Validates that `value` is a safe, single URL path segment (non-empty,
/// ASCII unreserved characters only, and neither `"."` nor `".."`).
///
/// Prevents path traversal (`..`, `/`, `\`) and query/fragment smuggling
/// (`?`, `#`, `%`, `&`) when interpolating IDs into API route paths.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `value` is empty or contains disallowed characters.
#[inline(never)]
pub fn validate_path_segment(value: &str, label: &str) -> Result<(), SyncError> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
    {
        return Err(SyncError::Protocol(format!("invalid {label} path segment")));
    }
    Ok(())
}

/// Converts a verified JavaScript integer (`f64`) returned by `tearleads-core`
/// into a `u64`, rejecting negative, non-finite, fractional, or `> 2^53 - 1` values.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `value` is not a safe non-negative integer.
#[inline(never)]
pub fn f64_to_u64(value: f64) -> Result<u64, SyncError> {
    #[allow(clippy::cast_precision_loss)]
    let max_safe = MAX_SAFE_JS_INTEGER as f64;
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > max_safe {
        return Err(SyncError::Protocol(format!(
            "expected safe non-negative integer, got {}",
            tearleads_core::canonical::format_js_number(value)
        )));
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(value as u64)
}

fn hex_nibble(byte: u8) -> Result<u8, SyncError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        _ => Err(SyncError::crypto("invalid lowercase hex digit")),
    }
}
