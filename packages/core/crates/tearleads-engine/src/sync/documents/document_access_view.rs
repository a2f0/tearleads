//! Summary projection, target-hash cross-checking, and attachment verification
//! incident mapping for [`super::ReadDocumentAccessStepMachine`].

use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::crawl::places::places_parse::json_array as list;
use crate::sync::documents::document_stale_heal_support::collect_verified_container_heads;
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

pub(super) fn projection_has_document_manifest(
    doc_projection: &Value,
    manifest_hash: &str,
) -> bool {
    if doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        == Some(manifest_hash)
    {
        return true;
    }
    list(doc_projection, "documentManifestHistory")
        .iter()
        .any(|entry| entry.get("manifestHash").and_then(Value::as_str) == Some(manifest_hash))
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

fn hash_mismatch(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        message,
    ))
}

fn sorted_strings(rows: &[Value], field: &str, label: &str) -> Result<Vec<String>, SyncError> {
    let mut values = Vec::with_capacity(rows.len());
    for row in rows {
        let s = row
            .get(field)
            .and_then(Value::as_str)
            .ok_or_else(|| hash_mismatch(&format!("{label} missing {field}")))?;
        values.push(s.to_owned());
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

fn sorted_served_strings(obj: &Value, field: &str) -> Result<Vec<String>, SyncError> {
    let arr = obj
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| hash_mismatch(&format!("documentKekTargets missing {field} array")))?;
    let mut values = Vec::with_capacity(arr.len());
    for entry in arr {
        let s = entry.as_str().ok_or_else(|| {
            hash_mismatch(&format!(
                "documentKekTargets.{field} entry must be a string"
            ))
        })?;
        values.push(s.to_owned());
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

fn project_target_refs(value: &Value, label: &str) -> Result<Vec<Value>, SyncError> {
    let arr = value
        .as_array()
        .ok_or_else(|| hash_mismatch(&format!("{label} must be an array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            return Err(hash_mismatch(&format!("{label} entry must be an object")));
        };
        let get = |k: &str| obj.get(k).cloned().unwrap_or(Value::Null);
        out.push(crate::json_obj! {
            "containerId": get("containerId"),
            "containerManifestHash": get("containerManifestHash"),
            "containerKeyEpochId": get("containerKeyEpochId"),
            "containerKeyEpoch": get("containerKeyEpoch"),
        });
    }
    Ok(out)
}

fn check_served_str(obj: &Value, key: &str, want: &str, label: &str) -> Result<(), SyncError> {
    if obj.get(key).and_then(Value::as_str) == Some(want) {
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
    doc_projection: &Value,
) -> Result<ProjectionSummaryOutcome, SyncError> {
    let link_set_manifest_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("verified documentManifest missing manifestHash"))?
        .to_owned();
    let linked_ids = sorted_served_strings(
        doc_projection
            .pointer("/documentManifest/state")
            .unwrap_or(&Value::Null),
        "linkedContainerIds",
    )?;
    let heads = collect_verified_container_heads(doc_projection)?;

    let kek_targets = doc_projection
        .get("documentKekTargets")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing documentKekTargets"))?;
    check_served_str(
        kek_targets,
        "linkSetManifestHash",
        &link_set_manifest_hash,
        "documentKekTargets",
    )?;
    let served_refs = project_target_refs(
        kek_targets.get("targets").unwrap_or(&Value::Null),
        "documentKekTargets.targets",
    )?;
    if sorted_strings(&served_refs, "containerId", "documentKekTargets.targets")? != linked_ids {
        return Err(hash_mismatch(
            "documentKekTargets.targets containerId set mismatch",
        ));
    }
    let served_kek_hash =
        compute_document_content_key_target_hash(&Value::Array(served_refs.clone()))?;
    check_served_str(
        kek_targets,
        "documentKeyTargetHash",
        &served_kek_hash,
        "documentKekTargets",
    )?;
    if sorted_served_strings(kek_targets, "linkedContainerManifestHashes")?
        != sorted_strings(&served_refs, "containerManifestHash", "documentKekTargets")?
    {
        return Err(hash_mismatch("linkedContainerManifestHashes mismatch"));
    }
    if sorted_served_strings(kek_targets, "linkedContainerKeyEpochIds")?
        != sorted_strings(&served_refs, "containerKeyEpochId", "documentKekTargets")?
    {
        return Err(hash_mismatch("linkedContainerKeyEpochIds mismatch"));
    }

    let content_key = doc_projection
        .get("contentKeyBundle")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing contentKeyBundle"))?;
    let bundle_refs = project_target_refs(
        content_key.get("targets").unwrap_or(&Value::Null),
        "contentKeyBundle.targets",
    )?;
    let content_key_target_count = bundle_refs.len();
    let content_key_target_hash =
        compute_document_content_key_target_hash(&Value::Array(bundle_refs))?;
    check_served_str(
        content_key,
        "targetHash",
        &content_key_target_hash,
        "contentKeyBundle",
    )?;

    // Cross-check every served target whose linked folder head was verified.
    // A disagreement here can occur when a folder rotates between the server's
    // KEK-target read and its folder-path read, so report TornRead for a retry.
    let mut verified_head_count = 0_usize;
    for target in &served_refs {
        let cid = target["containerId"].as_str().unwrap_or_default();
        if let Some((head_mh, head_ep_id, head_ep, _)) = heads.get(cid) {
            verified_head_count += 1;
            let matches_head = target["containerManifestHash"].as_str() == Some(head_mh.as_str())
                && target["containerKeyEpochId"].as_str() == Some(head_ep_id.as_str())
                && target["containerKeyEpoch"].as_u64() == Some(u64::from(*head_ep));
            if !matches_head {
                return Ok(ProjectionSummaryOutcome::TornRead(format!(
                    "documentKekTargets for {cid} disagrees with verified container head"
                )));
            }
        }
    }
    let all_heads_verified = verified_head_count == linked_ids.len();
    Ok(ProjectionSummaryOutcome::Verified(
        VerifiedProjectionSummary {
            document_key_target_hash: all_heads_verified.then_some(served_kek_hash),
            document_kek_target_count: verified_head_count,
            linked_container_key_epoch_count: verified_head_count,
            linked_container_manifest_count: verified_head_count,
            link_set_manifest_hash,
            content_key_target_hash,
            content_key_target_count,
        },
    ))
}

/// Projects the verified `doc_projection`, verified target summary, and
/// verified active `bindings` into the exact summary shape Document Get Info
/// displays.
pub(super) fn show_document_access(
    doc_projection: &Value,
    summary: &VerifiedProjectionSummary,
    bindings: &[BlobAttachmentSummaryWire],
) -> Value {
    let manifest_bundle = doc_projection
        .get("documentManifest")
        .unwrap_or(&Value::Null);
    let manifest = manifest_bundle.get("manifest").unwrap_or(&Value::Null);
    let state = manifest_bundle.get("state").unwrap_or(&Value::Null);
    let content_key = doc_projection
        .get("contentKeyBundle")
        .unwrap_or(&Value::Null);
    let opt = |obj: &Value, key: &str| obj.get(key).cloned().unwrap_or(Value::Null);

    let authorizing_paths: Vec<Value> = list(doc_projection, "authorizingContainerPaths")
        .iter()
        .map(|entry| {
            let path = list(entry, "path");
            let leaf_bundle = path.last().unwrap_or(&Value::Null);
            let leaf_state = leaf_bundle.get("state").unwrap_or(&Value::Null);
            let leaf_kek = list(entry, "containerKeks").last().unwrap_or(&Value::Null);
            let pick = |key: &str| {
                leaf_state
                    .get(key)
                    .or_else(|| entry.get(key))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            };
            crate::json_obj! {
                "containerId": pick("containerId"),
                "containerKeyEpoch": opt(leaf_kek, "containerKeyEpoch"),
                "containerKeyEpochId": opt(leaf_kek, "containerKeyEpochId"),
                "leafManifestHash": opt(leaf_bundle, "manifestHash"),
                "organizationId": pick("organizationId"),
                "pathLength": path.len(),
            }
        })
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

    let manifest_epoch = state
        .get("epoch")
        .or_else(|| manifest.get("epoch"))
        .and_then(Value::as_i64);
    let previous_manifest_hash = state
        .get("previousManifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let referenced_principal_count = manifest
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .map(Vec::len);

    crate::json_obj! {
        "status": "read",
        "activeAttachmentBindings": attachment_rows,
        "authorizingContainerPaths": authorizing_paths,
        "contentKeyEpoch": opt(content_key, "contentKeyEpoch"),
        "contentKeyTargetCount": summary.content_key_target_count,
        "contentKeyTargetHash": summary.content_key_target_hash.as_str(),
        "currentManifestHash": summary.link_set_manifest_hash.as_str(),
        "documentContainerManifestHistoryCount": list(doc_projection, "documentContainerManifestHistory").len(),
        "documentKekTargetCount": summary.document_kek_target_count,
        "documentKeyTargetHash": summary.document_key_target_hash.as_deref(),
        "documentManifestContainerPathCount": list(doc_projection, "documentManifestContainerPaths").len(),
        "documentManifestHistoryCount": list(doc_projection, "documentManifestHistory").len(),
        "linkedContainerKeyEpochCount": summary.linked_container_key_epoch_count,
        "linkedContainerManifestCount": summary.linked_container_manifest_count,
        "linkSetManifestHash": summary.link_set_manifest_hash.as_str(),
        "manifestEpoch": manifest_epoch,
        "previousManifestHash": previous_manifest_hash,
        "referencedPrincipalCount": referenced_principal_count,
    }
}
