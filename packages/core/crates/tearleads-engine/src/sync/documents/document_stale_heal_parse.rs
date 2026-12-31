//! Explicit JSON parsing boundary for stale document content-key bundle
//! healing, frontier refresh inputs, and inline/log DEK recovery views.

use serde_json::Value;

use crate::sync::SyncError;
pub(crate) use crate::sync::documents::document_heads_parse::extract_doc_org_id;
pub(in crate::sync) use crate::sync::documents::document_heads_parse::{
    VerifiedDocWrapTarget, VerifiedHeadMap, VerifiedTargetEntry, build_authorizing_path_refs,
    collect_authorizing_manifest_hashes, collect_verified_container_heads, req_field,
    req_positive_u32, resolve_verified_wrap_targets, verified_link_set_manifest_hash,
    verified_target_entries,
};
use crate::sync::documents::document_stale_heal::is_content_key_bundle_stale_input;
use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::proj::projections_logs_parse::{
    DocumentDekLogEpochWire, DocumentDekTargetWire, SealedDocumentDekKeyringWire,
    parse_document_dek_log_epochs, parse_document_dek_targets, parse_optional_document_dek_keyring,
};

/// Borrowed target identity tuple parsed from a `contentKeyBundle.targets` entry.
#[derive(Clone, Copy)]
pub(in crate::sync) struct BundleTargetKey<'a> {
    pub(in crate::sync) id: Option<&'a str>,
    pub(in crate::sync) manifest_hash: Option<&'a str>,
    pub(in crate::sync) key_epoch_id: Option<&'a str>,
    pub(in crate::sync) key_epoch: Option<u64>,
}

/// Parsed inputs for [`is_content_key_bundle_stale_input`].
pub(in crate::sync) enum ParsedBundleStaleness<'a> {
    /// `contentKeyBundle.linkSetManifestHash` already differs from `documentManifest.manifestHash`.
    LinkSetChanged,
    /// Link-set hashes match; check whether every verified linked folder head appears in `bundle_targets`.
    CheckHeads {
        verified_targets: Vec<VerifiedTargetEntry<'a>>,
        bundle_targets: Vec<BundleTargetKey<'a>>,
    },
}

/// Parsed `documentManifest` and `authorizingContainerPaths` inputs for
/// [`crate::sync::documents::document_stale_heal::finish_stale_heal_with_prior_entries`].
pub(in crate::sync) struct StaleHealWrapPlan {
    pub(in crate::sync) verified_targets: Vec<VerifiedDocWrapTarget>,
    pub(in crate::sync) auth_hashes: Vec<String>,
}

/// Parsed inputs for [`crate::sync::documents::document_stale_heal_seal::build_refreshed_frontier`].
pub(in crate::sync) struct ParsedRefreshedFrontier<'a> {
    pub(in crate::sync) link_set_manifest_hash: ManifestHash<'a>,
    pub(in crate::sync) verified_targets: Vec<VerifiedTargetEntry<'a>>,
}

/// Parsed push-request metadata extracted from a verified document projection.
pub(in crate::sync) struct ParsedPushProjection<'a> {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) auth_refs: Value,
    pub(in crate::sync) dep_hashes: Vec<String>,
    pub(in crate::sync) frontier_input: ParsedRefreshedFrontier<'a>,
}

/// Borrowed predecessor-bridge fields parsed from `contentKeyBundle.predecessorBridge`.
#[derive(Clone, Copy)]
pub(in crate::sync) struct ParsedPredecessorBridge<'a> {
    pub(in crate::sync) predecessor_commitment: &'a str,
    pub(in crate::sync) iv: &'a str,
    pub(in crate::sync) wrapped_key: &'a str,
}

/// Borrowed inline keyring and predecessor-bridge fields parsed from `contentKeyBundle`.
#[derive(Clone, Copy)]
pub(in crate::sync) struct ParsedInlineDekHistory<'a> {
    pub(in crate::sync) has_sealed_keyring: bool,
    pub(in crate::sync) keyring_iv: Option<&'a str>,
    pub(in crate::sync) keyring_sealed: Option<&'a str>,
    pub(in crate::sync) predecessor_bridge: Option<ParsedPredecessorBridge<'a>>,
}

/// Parsed stale `contentKeyBundle` fields for DEK history recovery.
pub(in crate::sync) struct ParsedStaleContentKeyBundle<'a> {
    pub(in crate::sync) targets: Vec<DocumentDekTargetWire>,
    pub(in crate::sync) sealed_keyring_wire: Option<SealedDocumentDekKeyringWire>,
    pub(in crate::sync) inline_history: ParsedInlineDekHistory<'a>,
}

/// Parsed inputs for [`crate::sync::documents::document_stale_heal_support::recover_prior_document_deks_from_log`].
pub(in crate::sync) struct ParsedDekLogRecovery {
    pub(in crate::sync) sealed_keyring: Option<SealedDocumentDekKeyringWire>,
    pub(in crate::sync) parsed_epochs: Vec<DocumentDekLogEpochWire>,
}

/// Parsed verified document projection fields needed to plan a stale DEK heal.
pub(in crate::sync) struct ParsedStaleHealInput<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) organization_id: OrganizationId<'a>,
    pub(in crate::sync) link_set_manifest_hash: ManifestHash<'a>,
    pub(in crate::sync) expected_target_hash: &'a str,
    pub(in crate::sync) stale_bundle: ParsedStaleContentKeyBundle<'a>,
    pub(in crate::sync) wrap_plan: StaleHealWrapPlan,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
}

/// Parsed active (non-stale) `contentKeyBundle` fields for current-DEK push unwrapping.
pub(in crate::sync) struct ParsedActiveBundle<'a> {
    pub(in crate::sync) epoch: u32,
    pub(in crate::sync) commitment: &'a str,
    pub(in crate::sync) targets: Vec<DocumentDekTargetWire>,
}

fn req_content_key_epoch(val: &Value) -> Result<u32, SyncError> {
    req_positive_u32(
        val,
        "contentKeyEpoch",
        "contentKeyBundle missing contentKeyEpoch",
        "contentKeyEpoch out of u32 range",
    )
}

fn req_content_key_bundle(doc_projection: &Value) -> Result<&Value, SyncError> {
    doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))
}

fn req_kek_targets(doc_projection: &Value) -> Result<&Value, SyncError> {
    doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("document projection missing documentKekTargets"))
}

fn req_doc_state_and_kek_targets(doc_projection: &Value) -> Result<(&Value, &Value), SyncError> {
    let doc_state = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    Ok((doc_state, req_kek_targets(doc_projection)?))
}

fn parse_optional_dek_targets(bundle: &Value) -> Result<Vec<DocumentDekTargetWire>, SyncError> {
    match bundle.get("targets").and_then(Value::as_array) {
        Some(arr) => parse_document_dek_targets(arr),
        None => Ok(Vec::new()),
    }
}

fn parse_bundle_target_key(target: &Value) -> BundleTargetKey<'_> {
    BundleTargetKey {
        id: target.get("containerId").and_then(Value::as_str),
        manifest_hash: target.get("containerManifestHash").and_then(Value::as_str),
        key_epoch_id: target.get("containerKeyEpochId").and_then(Value::as_str),
        key_epoch: target.get("containerKeyEpoch").and_then(Value::as_u64),
    }
}

pub(in crate::sync) fn parse_bundle_staleness_input(
    doc_projection: &Value,
) -> Result<ParsedBundleStaleness<'_>, SyncError> {
    let bundle = req_content_key_bundle(doc_projection)?;
    let manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let wrapped_at = req_field(bundle, "linkSetManifestHash", "contentKeyBundle")?;
    if wrapped_at != req_field(manifest, "manifestHash", "documentManifest")? {
        return Ok(ParsedBundleStaleness::LinkSetChanged);
    }
    let verified_targets = verified_target_entries(doc_projection)?;
    let raw_targets = bundle
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing targets"))?;
    let bundle_targets = raw_targets.iter().map(parse_bundle_target_key).collect();
    Ok(ParsedBundleStaleness::CheckHeads {
        verified_targets,
        bundle_targets,
    })
}

/// Whether the document needs a new key before its next edit: its link set
/// changed, or a linked folder is not at the state that the key is wrapped for.
///
/// Decided from the verified manifests. `documentKekTargets` and the bundle's
/// `targetHash` are only what the server says, and a server that calls an old
/// key current would have this device go on writing with it.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if required fields are missing.
pub(crate) fn is_content_key_bundle_stale(doc_projection: &Value) -> Result<bool, SyncError> {
    let input = parse_bundle_staleness_input(doc_projection)?;
    Ok(is_content_key_bundle_stale_input(&input))
}

pub(in crate::sync) fn parse_refreshed_frontier_input(
    doc_projection: &Value,
) -> Result<ParsedRefreshedFrontier<'_>, SyncError> {
    let kek_targets = req_kek_targets(doc_projection)?;
    let link_set_manifest_hash = ManifestHash::new(verified_link_set_manifest_hash(
        doc_projection,
        kek_targets,
    )?);
    let verified_targets = verified_target_entries(doc_projection)?;
    Ok(ParsedRefreshedFrontier {
        link_set_manifest_hash,
        verified_targets,
    })
}

pub(in crate::sync) fn parse_push_projection(
    doc_projection: &Value,
) -> Result<ParsedPushProjection<'_>, SyncError> {
    Ok(ParsedPushProjection {
        organization_id: extract_doc_org_id(doc_projection)?,
        auth_refs: build_authorizing_path_refs(doc_projection)?,
        dep_hashes: collect_authorizing_manifest_hashes(doc_projection)?,
        frontier_input: parse_refreshed_frontier_input(doc_projection)?,
    })
}

fn non_empty<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub(in crate::sync) fn parse_inline_dek_history(
    stale_bundle: &Value,
) -> ParsedInlineDekHistory<'_> {
    let keyring = stale_bundle.get("sealedKeyring").filter(|v| !v.is_null());
    let predecessor_bridge = stale_bundle
        .get("predecessorBridge")
        .filter(|v| !v.is_null())
        .and_then(|br| {
            Some(ParsedPredecessorBridge {
                predecessor_commitment: non_empty(br, "predecessorCommitment")?,
                iv: non_empty(br, "iv")?,
                wrapped_key: non_empty(br, "wrappedKey")?,
            })
        });
    ParsedInlineDekHistory {
        has_sealed_keyring: keyring.is_some(),
        keyring_iv: keyring.and_then(|kr| non_empty(kr, "iv")),
        keyring_sealed: keyring.and_then(|kr| non_empty(kr, "sealed")),
        predecessor_bridge,
    }
}

pub(in crate::sync) fn parse_stale_content_key_bundle(
    stale_bundle: &Value,
) -> Result<ParsedStaleContentKeyBundle<'_>, SyncError> {
    Ok(ParsedStaleContentKeyBundle {
        targets: parse_optional_dek_targets(stale_bundle)?,
        sealed_keyring_wire: parse_optional_document_dek_keyring(stale_bundle.get("sealedKeyring")),
        inline_history: parse_inline_dek_history(stale_bundle),
    })
}

pub(in crate::sync) fn parse_dek_log_recovery(
    doc_projection: &Value,
    log_epochs: &[Value],
) -> Result<ParsedDekLogRecovery, SyncError> {
    let stale_bundle = req_content_key_bundle(doc_projection)?;
    Ok(ParsedDekLogRecovery {
        sealed_keyring: parse_optional_document_dek_keyring(stale_bundle.get("sealedKeyring")),
        parsed_epochs: parse_document_dek_log_epochs(log_epochs)?,
    })
}

#[inline]
fn build_stale_heal_wrap_plan(
    doc_projection: &Value,
    doc_state: &Value,
    kek_targets: &Value,
) -> Result<StaleHealWrapPlan, SyncError> {
    Ok(StaleHealWrapPlan {
        verified_targets: resolve_verified_wrap_targets(doc_projection, doc_state, kek_targets)?,
        auth_hashes: collect_authorizing_manifest_hashes(doc_projection)?,
    })
}

pub(in crate::sync) fn parse_stale_heal_wrap_plan(
    doc_projection: &Value,
) -> Result<StaleHealWrapPlan, SyncError> {
    let (doc_state, kek_targets) = req_doc_state_and_kek_targets(doc_projection)?;
    build_stale_heal_wrap_plan(doc_projection, doc_state, kek_targets)
}

pub(in crate::sync) fn parse_stale_heal_input(
    doc_projection: &Value,
) -> Result<ParsedStaleHealInput<'_>, SyncError> {
    let document_id = DocumentId::new(req_field(
        doc_projection,
        "documentId",
        "document projection",
    )?);
    let (doc_state, kek_targets) = req_doc_state_and_kek_targets(doc_projection)?;
    let organization_id = OrganizationId::new(req_field(
        doc_state,
        "organizationId",
        "documentManifest.state",
    )?);
    let stale_bundle_val = req_content_key_bundle(doc_projection)?;
    let stale_epoch = req_content_key_epoch(stale_bundle_val)?;
    let stale_commitment = req_field(stale_bundle_val, "contentKeyCommitment", "contentKeyBundle")?;
    let link_set_manifest_hash = ManifestHash::new(verified_link_set_manifest_hash(
        doc_projection,
        kek_targets,
    )?);
    let expected_target_hash =
        req_field(kek_targets, "documentKeyTargetHash", "documentKekTargets")?;
    let wrap_plan = build_stale_heal_wrap_plan(doc_projection, doc_state, kek_targets)?;
    Ok(ParsedStaleHealInput {
        document_id,
        organization_id,
        link_set_manifest_hash,
        expected_target_hash,
        stale_bundle: parse_stale_content_key_bundle(stale_bundle_val)?,
        wrap_plan,
        stale_epoch,
        stale_commitment,
    })
}

pub(in crate::sync) fn parse_active_bundle(
    doc_projection: &Value,
) -> Result<ParsedActiveBundle<'_>, SyncError> {
    let bundle = req_content_key_bundle(doc_projection)?;
    let epoch = req_content_key_epoch(bundle)?;
    let commitment = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    Ok(ParsedActiveBundle {
        epoch,
        commitment,
        targets: parse_optional_dek_targets(bundle)?,
    })
}

#[cfg(test)]
#[path = "document_stale_heal_parse_tests.rs"]
mod tests;
