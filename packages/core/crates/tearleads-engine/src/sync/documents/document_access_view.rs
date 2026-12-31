//! Summary projection, target-hash cross-checking, and attachment verification
//! incident mapping for [`super::ReadDocumentAccessStepMachine`].

use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::documents::document_access_parse::{
    AuthorizingPathDisplayView, DocumentAccessDisplayView, DocumentTargetRef,
    ParsedProjectionSummaryInputs,
};
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;

pub(super) fn is_keying_incident(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Keying(_) | SyncError::Repo(RepoError::FalseGroupPolicy(_))
    )
}

pub(super) fn is_document_unavailable_code(code: Option<&str>) -> bool {
    matches!(
        code,
        None | Some("forbidden" | "document_not_found" | "document_access_denied")
    )
}

pub(super) fn map_attachment_verification_incident(err: &SyncError) -> Option<SyncError> {
    match err {
        SyncError::Crypto(msg) => {
            let code = if msg.contains("signature") {
                KeyingVerificationCode::SignatureMismatch
            } else if msg.contains("hash") {
                KeyingVerificationCode::HashMismatch
            } else if msg.contains("unverified document manifest") || msg.contains("missing") {
                KeyingVerificationCode::MissingDependency
            } else {
                KeyingVerificationCode::InvalidShape
            };
            Some(SyncError::Keying(KeyingRefusal::verification(
                code,
                msg.clone(),
            )))
        }
        SyncError::Protocol(msg) => {
            let code = if msg.contains("duplicate slotId") {
                KeyingVerificationCode::DuplicateEntry
            } else {
                KeyingVerificationCode::InvalidShape
            };
            Some(SyncError::Keying(KeyingRefusal::verification(
                code,
                msg.clone(),
            )))
        }
        // Keying/FalseGroupPolicy are already recorded verbatim by the caller;
        // network, HTTP, and SQLite I/O errors are not keying incidents.
        _ => None,
    }
}

/// Verified target hashes and counts derived exclusively from verified
/// manifests, verified linked-container heads, and signed content-key bundle
/// targets. `document_key_target_hash` is `None` when a read-only member lacks
/// verified heads for an unreadable co-linked folder.
pub(super) struct VerifiedProjectionSummary {
    document_key_target_hash: Option<String>,
    document_kek_target_count: usize,
    linked_container_key_epoch_count: usize,
    linked_container_manifest_count: usize,
    link_set_manifest_hash: String,
    content_key_target_hash: String,
    content_key_target_count: usize,
}

pub(super) enum ProjectionSummaryOutcome {
    Verified(VerifiedProjectionSummary),
    /// Served `documentKekTargets` are internally consistent for the verified
    /// link set, but disagree with a newer verified container head — an honest
    /// read race between reading KEK targets and folder paths.
    TornRead(String),
}

#[inline(never)]
fn hash_mismatch(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        message,
    ))
}

fn sorted_target_strs<'a>(
    targets: &[DocumentTargetRef<'a>],
    select: fn(&DocumentTargetRef<'a>) -> &'a str,
) -> Vec<&'a str> {
    let mut values: Vec<&'a str> = targets.iter().map(select).collect();
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    values
}

#[inline(never)]
fn check_served_str(
    got: Option<&str>,
    key: &str,
    want: &str,
    label: &str,
) -> Result<(), SyncError> {
    if got == Some(want) {
        Ok(())
    } else {
        Err(hash_mismatch(&format!("{label}.{key} mismatch")))
    }
}

/// Verifies `documentKekTargets` and `contentKeyBundle` summary hashes against
/// verified projection manifests, verified container heads, and signed bundle
/// targets. Refuses forgeries with [`SyncError::Keying`], reports honest
/// read-race head skew as [`ProjectionSummaryOutcome::TornRead`], and leaves
/// `documentKeyTargetHash` as `None` when a read-only member cannot observe
/// every co-linked folder's head.
pub(super) fn verify_projection_summary_fields(
    inputs: &ParsedProjectionSummaryInputs<'_>,
) -> Result<ProjectionSummaryOutcome, SyncError> {
    let kek = &inputs.kek_targets;
    check_served_str(
        kek.link_set_manifest_hash,
        "linkSetManifestHash",
        inputs.link_set_manifest_hash,
        "documentKekTargets",
    )?;
    if sorted_target_strs(&kek.targets, |t| t.id) != inputs.linked_ids {
        return Err(hash_mismatch(
            "documentKekTargets.targets containerId set mismatch",
        ));
    }
    let served_json: Vec<Value> = kek
        .targets
        .iter()
        .copied()
        .map(DocumentTargetRef::to_json)
        .collect();
    let served_kek_hash = compute_document_content_key_target_hash(&Value::Array(served_json))?;
    check_served_str(
        kek.document_key_target_hash,
        "documentKeyTargetHash",
        &served_kek_hash,
        "documentKekTargets",
    )?;
    if kek.linked_manifest_hashes != sorted_target_strs(&kek.targets, |t| t.manifest_hash) {
        return Err(hash_mismatch("linkedContainerManifestHashes mismatch"));
    }
    if kek.linked_key_epoch_ids != sorted_target_strs(&kek.targets, |t| t.key_epoch_id) {
        return Err(hash_mismatch("linkedContainerKeyEpochIds mismatch"));
    }

    let content_key_target_count = inputs.content_key.targets.len();
    let bundle_json: Vec<Value> = inputs
        .content_key
        .targets
        .iter()
        .copied()
        .map(DocumentTargetRef::to_json)
        .collect();
    let content_key_target_hash =
        compute_document_content_key_target_hash(&Value::Array(bundle_json))?;
    check_served_str(
        inputs.content_key.target_hash,
        "targetHash",
        &content_key_target_hash,
        "contentKeyBundle",
    )?;

    // Cross-check every served target whose linked folder head was verified.
    // A disagreement here can occur when a folder rotates between the server's
    // KEK-target read and its folder-path read, so report TornRead for a retry.
    let mut verified_head_count = 0_usize;
    for target in &kek.targets {
        let cid = target.id;
        if let Some((head_mh, head_ep_id, head_ep, _)) = inputs.heads.get(cid) {
            verified_head_count += 1;
            let matches_head = target.manifest_hash == head_mh.as_str()
                && target.key_epoch_id == head_ep_id.as_str()
                && target.key_epoch == u64::from(*head_ep);
            if !matches_head {
                return Ok(ProjectionSummaryOutcome::TornRead(format!(
                    "documentKekTargets for {cid} disagrees with verified container head"
                )));
            }
        }
    }
    let all_heads_verified = verified_head_count == inputs.linked_ids.len();
    Ok(ProjectionSummaryOutcome::Verified(
        VerifiedProjectionSummary {
            document_key_target_hash: all_heads_verified.then_some(served_kek_hash),
            document_kek_target_count: verified_head_count,
            linked_container_key_epoch_count: verified_head_count,
            linked_container_manifest_count: verified_head_count,
            link_set_manifest_hash: inputs.link_set_manifest_hash.to_owned(),
            content_key_target_hash,
            content_key_target_count,
        },
    ))
}

/// Projects the parsed verified document display view, verified target summary,
/// and verified active `bindings` into the exact summary shape Document Get
/// Info displays.
pub(super) fn show_document_access(
    display: &DocumentAccessDisplayView<'_>,
    summary: &VerifiedProjectionSummary,
    bindings: &[BlobAttachmentSummaryWire],
) -> Value {
    let authorizing_paths: Vec<Value> = display
        .authorizing_paths
        .iter()
        .copied()
        .map(AuthorizingPathDisplayView::to_json)
        .collect();

    let mut attachment_rows: Vec<Value> = bindings
        .iter()
        .map(|b| {
            let bind_ev = b.binding_event.get("event");
            let ev_str = |k: &str| bind_ev.and_then(|e| e.get(k)).and_then(Value::as_str);
            let wh_str = |k: &str| b.write_header.get(k).and_then(Value::as_str);
            let mut row = serde_json::Map::new();
            let _ = row.insert("bindingId".to_owned(), Value::String(b.binding_id.clone()));
            let _ = row.insert("blobId".to_owned(), Value::String(b.blob_id.clone()));
            let _ = row.insert("slotId".to_owned(), Value::String(b.slot_id.clone()));
            for (k, v) in [
                ("previousBindingId", b.previous_binding_id.as_deref()),
                ("binderUserId", ev_str("signerUserId")),
                ("binderDeviceId", ev_str("signerDeviceId")),
                ("binderKeyFingerprint", ev_str("signerKeyFingerprint")),
                ("binderSignedAt", ev_str("signedAt")),
                ("uploaderUserId", wh_str("writerUserId")),
                ("uploaderDeviceId", wh_str("writerDeviceId")),
                ("uploaderKeyFingerprint", wh_str("writerKeyFingerprint")),
                ("uploaderSignedAt", wh_str("signedAt")),
            ] {
                if let Some(val) = v.filter(|s| !s.is_empty()) {
                    let _ = row.insert(k.to_owned(), Value::String(val.to_owned()));
                }
            }
            Value::Object(row)
        })
        .collect();
    sort_stable_by(&mut attachment_rows, |left, right| {
        let [left_slot, right_slot] =
            [left, right].map(|v| v.get("slotId").and_then(Value::as_str).unwrap_or_default());
        compare_canonical_strings(left_slot, right_slot)
    });

    crate::json_obj! {
        "status": "read",
        "activeAttachmentBindings": attachment_rows,
        "authorizingContainerPaths": authorizing_paths,
        "contentKeyEpoch": display.content_key_epoch,
        "contentKeyTargetCount": summary.content_key_target_count,
        "contentKeyTargetHash": summary.content_key_target_hash.as_str(),
        "currentManifestHash": summary.link_set_manifest_hash.as_str(),
        "documentContainerManifestHistoryCount": display.history_counts.container_manifest_history,
        "documentKekTargetCount": summary.document_kek_target_count,
        "documentKeyTargetHash": summary.document_key_target_hash.as_deref(),
        "documentManifestContainerPathCount": display.history_counts.manifest_container_paths,
        "documentManifestHistoryCount": display.history_counts.manifest_history,
        "linkedContainerKeyEpochCount": summary.linked_container_key_epoch_count,
        "linkedContainerManifestCount": summary.linked_container_manifest_count,
        "linkSetManifestHash": summary.link_set_manifest_hash.as_str(),
        "manifestEpoch": display.manifest.epoch,
        "previousManifestHash": display.manifest.previous_manifest_hash,
        "referencedPrincipalCount": display.manifest.referenced_principal_count,
    }
}
