//! Container KEK, checkpoint, attachment-access, and held-citation JSON
//! boundary parsers for [`super::super::executor_keys`] and
//! [`super::super::executor_trust`].

use serde_json::Value;
use tearleads_client::repos::checkpoints::AccessManifestCheckpoint;
use tearleads_client::repos::verified_manifests::VerifiedAccessManifestBundle;

use crate::sync::SyncError;
use crate::sync::attachments::{AttachmentAccessMaterial, BlobContentKeyTargetRef};
use crate::sync::documents::document_stale_heal_seal::{
    build_authorizing_path_refs, collect_authorizing_manifest_hashes, extract_doc_org_id,
};
use crate::sync::documents::document_stale_heal_support::{
    req_field, resolve_verified_wrap_targets, verified_link_set_manifest_hash,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::keys::crypto_kek::ContainerKekKeyringWire;
use crate::sync::proj::projections_citations::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::projections::parse_optional_container_kek_keyring;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;

/// Parsed leaf and ancestor KEK metadata from a verified `ContainerWriterProjection`.
#[derive(Debug)]
pub(in crate::sync) struct ParsedContainerKekLevels<'a> {
    pub(in crate::sync) leaf_container_id: &'a str,
    pub(in crate::sync) leaf_epoch_id: &'a str,
    pub(in crate::sync) leaf_epoch: u32,
    pub(in crate::sync) leaf_keyring: Option<ContainerKekKeyringWire>,
    ancestors: &'a [Value],
}

impl ParsedContainerKekLevels<'_> {
    /// Iterates `(container_id, key_epoch_id)` pairs for ancestor KEK levels.
    pub(in crate::sync) fn ancestor_refs(&self) -> impl Iterator<Item = (&str, &str)> {
        self.ancestors.iter().filter_map(|anc| {
            Some((
                anc.get("containerId").and_then(Value::as_str)?,
                anc.get("containerKeyEpochId").and_then(Value::as_str)?,
            ))
        })
    }
}

/// Extracts `(leaf_manifest_hash, leaf_key_epoch_id)` from a verified container projection.
pub(in crate::sync) fn parse_container_projection_leaf_meta(
    projection: VerifiedContainerProjectionRef<'_>,
) -> Result<(String, String), SyncError> {
    let raw = projection.as_projection().as_raw();
    let leaf_m = raw
        .get("path")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::protocol("verified projection missing leaf"))?;
    let leaf_k = raw
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::protocol("verified projection missing leaf KEK"))?;
    let leaf_manifest_hash = req_field(leaf_m, "manifestHash", "leaf manifest")?.to_owned();
    let leaf_key_epoch_id = req_field(leaf_k, "containerKeyEpochId", "leaf KEK")?.to_owned();
    Ok((leaf_manifest_hash, leaf_key_epoch_id))
}

/// Parses leaf and ancestor KEK metadata from a verified `ContainerWriterProjection`.
pub(in crate::sync) fn parse_container_kek_levels(
    projection: VerifiedContainerProjectionRef<'_>,
) -> Result<ParsedContainerKekLevels<'_>, SyncError> {
    let keks_arr = projection
        .as_projection()
        .as_raw()
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing containerKeks"))?;
    let leaf_kek_level = keks_arr
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
    let leaf_container_id = req_field(leaf_kek_level, "containerId", "leaf containerKek")?;
    let leaf_epoch_id = req_field(leaf_kek_level, "containerKeyEpochId", "leaf containerKek")?;
    let leaf_ep_u64 = leaf_kek_level
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("leaf containerKek missing containerKeyEpoch"))?;
    let leaf_epoch = u32::try_from(leaf_ep_u64)
        .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
    let ancestors = keks_arr.split_last().map_or(&[][..], |(_, rest)| rest);
    let leaf_keyring = parse_optional_container_kek_keyring(leaf_kek_level.get("keyring"));
    Ok(ParsedContainerKekLevels {
        leaf_container_id,
        leaf_epoch_id,
        leaf_epoch,
        leaf_keyring,
        ancestors,
    })
}

/// Extracts `(iv, sealed)` from `bundle.sealedKeyring` when present and non-null.
#[must_use]
pub(in crate::sync) fn parse_bundle_sealed_keyring(
    bundle: ContentKeyBundleWire<'_>,
) -> Option<(&str, &str)> {
    let kr = bundle
        .as_raw()
        .get("sealedKeyring")
        .filter(|v| !v.is_null())?;
    Some((
        kr.get("iv").and_then(Value::as_str)?,
        kr.get("sealed").and_then(Value::as_str)?,
    ))
}

/// Parses verified container path bundles into checkpoint and verified-manifest rows.
pub(in crate::sync) fn parse_container_path_checkpoints(
    projection: VerifiedContainerProjectionRef<'_>,
    now_iso: &str,
) -> Result<
    (
        Vec<AccessManifestCheckpoint>,
        Vec<VerifiedAccessManifestBundle>,
    ),
    SyncError,
> {
    let path = projection
        .as_projection()
        .as_raw()
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("verified container projection missing non-empty path")
        })?;
    let mut checkpoints = Vec::with_capacity(path.len());
    let mut bundle_rows = Vec::with_capacity(path.len());
    for bundle in path {
        let mh = req_field(bundle, "manifestHash", "container path bundle")?;
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("container path bundle missing state"))?;
        let cid = req_field(state, "containerId", "container path bundle.state")?;
        let org_id = req_field(state, "organizationId", "container path bundle.state")?;
        let epoch = state.get("epoch").and_then(Value::as_i64).ok_or_else(|| {
            SyncError::protocol("container path bundle.state missing integer epoch")
        })?;
        let served = to_served_access_manifest_bundle(bundle)?;
        let digest = compute_access_manifest_bundle_digest(&served)?;
        let raw = serde_json::to_string(&served)
            .map_err(|e| SyncError::Protocol(format!("failed to serialize served bundle: {e}")))?;
        checkpoints.push(AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: org_id.to_owned(),
            object_id: cid.to_owned(),
            epoch,
            manifest_hash: mh.to_owned(),
            updated_at: now_iso.to_owned(),
        });
        bundle_rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh.to_owned(),
            organization_id: org_id.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid.to_owned(),
            epoch,
            bundle_json: raw,
            bundle_digest: digest,
            verified_at: now_iso.to_owned(),
        });
    }
    Ok((checkpoints, bundle_rows))
}

/// Parses verified [`AttachmentAccessMaterial`] from a verified `DocumentWriterProjection`.
#[inline(never)]
pub(in crate::sync) fn parse_attachment_access_material(
    doc_projection: VerifiedDocumentHeadRef<'_>,
    document_id: &str,
) -> Result<AttachmentAccessMaterial, SyncError> {
    let raw = doc_projection.as_projection();
    let organization_id = extract_doc_org_id(raw)?;
    let doc_manifest = raw
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let kek_targets = raw
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let document_manifest_hash = verified_link_set_manifest_hash(raw, kek_targets)?.to_owned();
    let authorizing_container_path_refs = build_authorizing_path_refs(raw)?;
    let authorizing_container_manifest_hashes = collect_authorizing_manifest_hashes(raw)?;
    let verified_targets = resolve_verified_wrap_targets(raw, doc_state, kek_targets)?;

    let mut wrap_targets = Vec::with_capacity(verified_targets.len());
    let mut container_public_keys_by_epoch_id = tearleads_core::canonical::StringMap::new();
    for t in verified_targets {
        let _ = container_public_keys_by_epoch_id.insert(t.key_epoch_id.clone(), t.public_key);
        wrap_targets.push(BlobContentKeyTargetRef {
            binding_id: String::new(),
            document_id: document_id.to_owned(),
            container_id: t.id,
            container_manifest_hash: t.manifest_hash,
            container_key_epoch_id: t.key_epoch_id,
            container_key_epoch: t.key_epoch,
        });
    }
    Ok(AttachmentAccessMaterial {
        organization_id,
        document_manifest_hash,
        authorizing_container_path_refs,
        authorizing_container_manifest_hashes,
        wrap_targets,
        container_public_keys_by_epoch_id,
    })
}

fn cache_policy_evidence_directories(held: &mut HeldProjectionCitations, projection: &Value) {
    let Some(payloads) = projection
        .get("policyEvidence")
        .and_then(|pe| pe.get("organizationPayloads"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for entry in payloads {
        if let (Some(sh), Some(payload)) = (
            entry
                .get("reference")
                .and_then(|r| r.get("stateHash"))
                .and_then(Value::as_str),
            entry.get("payload").filter(|v| !v.is_null()),
        ) {
            held.insert_directory_payload(sh.to_owned(), payload.clone());
        }
    }
}

/// Returns `true` when `projection`'s container path traverses any ID in `container_ids`.
#[must_use]
pub(in crate::sync) fn container_projection_touches_any(
    projection: VerifiedContainerProjectionRef<'_>,
    container_ids: &tearleads_core::canonical::StringSet,
) -> bool {
    projection
        .as_projection()
        .as_raw()
        .get("path")
        .and_then(Value::as_array)
        .is_some_and(|path| {
            path.iter().any(|bundle| {
                bundle
                    .get("state")
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str)
                    .is_some_and(|ancestor| container_ids.contains(ancestor))
            })
        })
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `ContainerWriterProjection` into `held`.
#[inline(never)]
pub(crate) fn cache_verified_container_projection(
    held: &mut HeldProjectionCitations,
    projection: VerifiedContainerProjectionRef<'_>,
) {
    let raw = projection.as_projection().as_raw();
    cache_policy_evidence_directories(held, raw);
    if let Some(path) = raw.get("path").and_then(Value::as_array) {
        for bundle in path {
            if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                held.insert_served_bundle(served);
            }
        }
    }
    if let Some(keks) = raw.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
            let _ = held.insert_kek_level(level.clone());
        }
    }
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `DocumentWriterProjection` into `held`.
#[inline(never)]
pub(crate) fn cache_verified_document_projection(
    held: &mut HeldProjectionCitations,
    doc_projection: VerifiedDocumentHeadRef<'_>,
) {
    let raw = doc_projection.as_projection();
    cache_policy_evidence_directories(held, raw);
    if let Some(m) = raw.get("documentManifest")
        && let Ok(served) = to_served_access_manifest_bundle(m)
    {
        held.insert_served_bundle(served);
    }
    for field in [
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        if let Some(arr) = raw.get(field).and_then(Value::as_array) {
            for bundle in arr {
                if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                    held.insert_served_bundle(served);
                }
            }
        }
    }
    if let Some(paths) = raw
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            cache_verified_container_projection(
                held,
                VerifiedContainerProjectionRef::from_verified(p),
            );
        }
    }
    if let Some(public_paths) = raw
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    {
        for p in public_paths {
            if let Some(arr) = p.get("path").and_then(Value::as_array) {
                for bundle in arr {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
        }
    }
}
