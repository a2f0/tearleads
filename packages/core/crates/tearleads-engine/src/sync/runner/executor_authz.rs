//! Verified [`DocumentWriteAuthorizationEvidence`] and container-path
//! builders for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`], covering current
//! projections, historical pulled updates (`syncResponseAuthorization.ts`
//! parity), and document purge proofs.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_types::{
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::author::{
    GroupPrincipalPolicyRef, build_referenced_principal_policies_json,
};
use crate::sync::runner::parse::authz_parse::{
    HistoricalContentKeyBundlesRef, IndexedContentKeyBundles, VerifiedPathProjectionRef,
    VerifiedProjectionManifestIndex, canonicalize_target_refs, parse_doc_authz_head,
    parse_document_id, parse_write_header_deps,
};

/// Builds `DocumentWriteAuthorizationEvidence` for the current verified
/// `doc_projection` head (used for current-head updates).
pub(in crate::sync) fn build_current_document_authorization(
    doc_projection: VerifiedDocumentHeadRef<'_>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    build_document_authorization(doc_projection, group_policies, false).map(|(auth, _)| auth)
}

#[inline(never)]
fn build_document_authorization<'a>(
    doc_projection: VerifiedDocumentHeadRef<'a>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    include_public: bool,
) -> Result<
    (
        DocumentWriteAuthorizationEvidence,
        VerifiedProjectionManifestIndex<'a>,
    ),
    SyncError,
> {
    let parsed = parse_doc_authz_head(doc_projection, include_public)?;
    let principal_policies = build_optional_policies(group_policies);
    Ok((
        DocumentWriteAuthorizationEvidence {
            document_manifest: parsed.doc_manifest_json,
            document_kek_targets: parsed.document_kek_targets,
            containers: parsed.containers,
            chains: parsed.chains,
            authorizing_container_paths: parsed.flat_paths,
            principal_policies,
            historical: false,
            floor_manifest_hashes: parsed.floor_manifest_hashes,
            container_event_dependencies: parsed.container_event_dependencies,
        },
        parsed.index,
    ))
}

/// Builds verified `DocumentWriteAuthorizationEvidence` anchored to a specific
/// `document_manifest_hash` (either the current head or a verified historical
/// manifest carried inside `doc_projection`), with `historical: true`
/// (`authorizationMembership: "referenced"` parity for attachment binding &
/// write-header verification, including detached grace-period recovery and
/// co-linked public-path folders).
pub(in crate::sync) fn build_attachment_document_authorization(
    doc_projection: VerifiedDocumentHeadRef<'_>,
    document_manifest_hash: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let (mut base, manifests) = build_document_authorization(doc_projection, group_policies, true)?;
    base.historical = true;
    if base
        .document_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        == Some(document_manifest_hash)
    {
        return Ok(base);
    }
    let (manifest_json, floors) =
        manifests.resolve_document_manifest(document_manifest_hash, || {
            SyncError::Crypto(format!(
                "attachment binding cites unverified document manifest {document_manifest_hash}"
            ))
        })?;
    base.document_manifest = manifest_json;
    base.floor_manifest_hashes = floors;
    Ok(base)
}

/// Builds verified current and historical write authorizations for pulled updates.
///
/// # Errors
/// Returns [`SyncError`] on malformed projection or unverified manifest/target hash.
pub(crate) fn build_document_write_authorizations_for_updates(
    doc_projection: VerifiedDocumentHeadRef<'_>,
    historical_bundles: HistoricalContentKeyBundlesRef<'_>,
    updates: &[DocumentSyncUpdateWire],
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<StringMap<DocumentWriteAuthorizationEvidence>, SyncError> {
    let mut map = StringMap::new();
    let current = build_current_document_authorization(doc_projection, group_policies)?;
    let current_manifest_hash = req_field(
        &current.document_manifest,
        "manifestHash",
        "documentManifest",
    )?;
    let current_target_hash = req_field(
        &current.document_kek_targets,
        "documentKeyTargetHash",
        "documentKekTargets",
    )?;
    let _ = map.insert(
        format!("{current_manifest_hash}\0{current_target_hash}"),
        current,
    );

    let manifests = VerifiedProjectionManifestIndex::from_verified(doc_projection, false);
    let bundles = historical_bundles.index_by_epoch(doc_projection);
    let document_id = parse_document_id(doc_projection)?;
    let principal_policies = build_optional_policies(group_policies);
    let ctx = HistoricalUpdateAuthzContext {
        document_id,
        doc_projection,
        manifests: &manifests,
        bundles: &bundles,
        principal_policies: principal_policies.as_ref(),
    };
    for update in updates {
        let access_hash = req_field(&update.write_header, "accessManifestHash", "writeHeader")?;
        let target_hash = req_field(&update.write_header, "targetHash", "writeHeader")?;
        let key = format!("{access_hash}\0{target_hash}");
        if map.contains_key(&key) {
            if update.authorization_targets.is_some() {
                let _ = verify_update_target_hash(update, target_hash, doc_projection, &bundles)?;
            }
            continue;
        }
        let evi = build_historical_update_authorization(&ctx, update, access_hash, target_hash)?;
        let _ = map.insert(key, evi);
    }
    Ok(map)
}

struct HistoricalUpdateAuthzContext<'a> {
    document_id: &'a str,
    doc_projection: VerifiedDocumentHeadRef<'a>,
    manifests: &'a VerifiedProjectionManifestIndex<'a>,
    bundles: &'a IndexedContentKeyBundles<'a>,
    principal_policies: Option<&'a Value>,
}

fn build_historical_update_authorization(
    ctx: &HistoricalUpdateAuthzContext<'_>,
    update: &DocumentSyncUpdateWire,
    access_hash: &str,
    target_hash: &str,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let (document_manifest, floor_manifest_hashes) =
        ctx.manifests.resolve_document_manifest(access_hash, || {
            SyncError::Crypto(format!(
                "pulled update {} cites unverified document manifest {access_hash}",
                update.id
            ))
        })?;
    let sorted_targets =
        verify_update_target_hash(update, target_hash, ctx.doc_projection, ctx.bundles)?;
    let dep_hashes = parse_write_header_deps(update)?;
    let container_event_dependencies = ctx.manifests.container_event_dependencies();
    let packed = ctx.manifests.reconstruct_dependency_paths(
        &dep_hashes,
        &floor_manifest_hashes,
        &container_event_dependencies,
    )?;
    let linked_mh: Vec<Value> = sorted_targets
        .iter()
        .filter_map(|t| t.get("containerManifestHash").cloned())
        .collect();
    let linked_ke: Vec<Value> = sorted_targets
        .iter()
        .filter_map(|t| t.get("containerKeyEpochId").cloned())
        .collect();
    Ok(DocumentWriteAuthorizationEvidence {
        document_manifest,
        document_kek_targets: crate::json_obj! {
            "documentId": ctx.document_id,
            "linkSetManifestHash": access_hash,
            "documentKeyTargetHash": target_hash,
            "linkedContainerManifestHashes": linked_mh,
            "linkedContainerKeyEpochIds": linked_ke,
            "targets": sorted_targets,
        },
        containers: packed.containers,
        chains: packed.chains,
        authorizing_container_paths: packed.flat_paths,
        principal_policies: ctx.principal_policies.cloned(),
        historical: true,
        floor_manifest_hashes,
        container_event_dependencies,
    })
}

/// Extracts a verified container path array (`[{ manifestHash, state, principals }]`)
/// from a verified `ContainerWriterProjection` or `DocumentWriterProjection`
/// for `verify_and_commit_document_purge_proof`.
pub(crate) fn extract_verified_container_path_json(
    projection: VerifiedPathProjectionRef<'_>,
) -> Result<Value, SyncError> {
    projection.extract_container_path_json()
}

pub(crate) fn build_optional_policies(
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Option<Value> {
    if group_policies.is_empty() {
        None
    } else {
        Some(build_referenced_principal_policies_json(group_policies))
    }
}

fn verify_update_target_hash(
    update: &DocumentSyncUpdateWire,
    target_hash: &str,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    bundles: &IndexedContentKeyBundles<'_>,
) -> Result<Vec<Value>, SyncError> {
    if let Some(ref explicit) = update.authorization_targets {
        let sorted = canonicalize_target_refs(explicit);
        if compute_document_content_key_target_hash(&Value::Array(sorted.clone()))? == target_hash {
            return Ok(sorted);
        }
        return Err(SyncError::Crypto(format!(
            "pulled update {} authorizationTargets hash disagrees with writeHeader targetHash",
            update.id
        )));
    }
    let candidates = bundles.candidate_targets_for(doc_projection, update.content_key_epoch());
    if candidates.is_empty() {
        return Err(SyncError::protocol(
            "missing contentKeyBundle targets for target refill",
        ));
    }
    for raw in candidates {
        let sorted = canonicalize_target_refs(raw);
        if compute_document_content_key_target_hash(&Value::Array(sorted.clone()))? == target_hash {
            return Ok(sorted);
        }
    }
    Err(SyncError::Crypto(format!(
        "pulled update {} authorizationTargets hash disagrees with writeHeader targetHash",
        update.id
    )))
}
