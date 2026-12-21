//! Cryptographic verification of container access manifests, document link-set
//! manifests, and signed document content-key bundles via `tearleads-core`,
//! settling ML-DSA-87 obligations FIRST and enforcing monotonic
//! `access_manifest_checkpoints` and terminal `document_purge_checkpoints`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_document_purge_checkpoint,
};
use tearleads_core::keying::container::access::{
    AccessEventBody, Cited, verify_signed_access_event,
};
use tearleads_core::keying::container::grants::{
    ContainerAccessManifestInput, verify_container_access_manifest,
};
use tearleads_core::keying::document::access::{
    DocumentLinkSetManifestInput, ReceivedManifest, verify_document_link_set_manifest,
};
use tearleads_core::keying::document::{
    DocumentContentKeyBundleInput, SealedText, verify_document_content_key_bundle,
};
use tearleads_core::keying::{Obligations, read_artifacts};

use super::{
    SyncError, artifact_from_json, artifact_undefined, f64_to_u64, hex_lower, verify_obligations,
};

/// Verified summary of a container access manifest bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedContainerManifestSummary {
    /// Container ID.
    pub container_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Verified manifest epoch (`>= 1`).
    pub epoch: u64,
    /// Verified 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// Verified 64-hex `eventHash`.
    pub event_hash: String,
    /// Parent container ID (`None` for roots).
    pub parent_container_id: Option<String>,
    /// Verified container key epoch ID, if present on the manifest.
    pub container_key_epoch_id: Option<String>,
}

/// Verified summary of a document link-set manifest bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDocumentManifestSummary {
    /// Server document ID.
    pub document_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Verified manifest epoch (`>= 1`).
    pub epoch: u64,
    /// Verified 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// Verified 64-hex `eventHash`.
    pub event_hash: String,
    /// Verified linked container IDs in canonical order.
    pub linked_container_ids: Vec<String>,
}

/// Verified summary of a signed document content-key bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDocumentKeyBundleSummary {
    /// Server document ID.
    pub document_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// 64-hex `contentKeyCommitment`.
    pub content_key_commitment: String,
    /// 64-hex `linkSetManifestHash`.
    pub link_set_manifest_hash: String,
    /// 64-hex bundle hash.
    pub bundle_hash: String,
}

/// Evidence passed into [`verify_container_manifest_bundle`].
#[derive(Debug, Clone, Copy)]
pub struct ContainerBundleVerificationContext<'a> {
    /// Full (completed) access manifest bundle JSON (`event`, `manifest`, `manifestHash`, `state`).
    pub bundle: &'a Value,
    /// Raw ML-DSA-87 public key (`2,592` bytes) for the event's signer.
    pub signer_public_key: &'a [u8],
    /// Optional `{ manifestHash, state }` of the verified predecessor manifest.
    pub previous_manifest: Option<&'a Value>,
    /// Optional verified container path before the event (for mutations past epoch 1).
    pub previous_container_path: Option<&'a Value>,
    /// Optional verified parent container path (for child `container.create`).
    pub parent_container_path: Option<&'a Value>,
    /// Optional verified destination parent container path (for `container.move`).
    pub destination_parent_container_path: Option<&'a Value>,
    /// Optional inline principal policy directory JSON.
    pub principal_policies: Option<&'a Value>,
    /// Whether to persist and enforce monotonic `access_manifest_checkpoints`.
    pub persist_checkpoint: bool,
    /// ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
}

/// Evidence passed into [`verify_document_link_set_bundle`].
#[derive(Debug, Clone, Copy)]
pub struct DocumentBundleVerificationContext<'a> {
    /// Full (completed) document link-set bundle JSON.
    pub bundle: &'a Value,
    /// Raw ML-DSA-87 public key (`2,592` bytes) for the event's signer.
    pub signer_public_key: &'a [u8],
    /// Verified target container path JSON (`ContainerPath` array).
    pub target_container_path: &'a Value,
    /// Optional `{ manifestHash, state }` of the verified predecessor document manifest.
    pub previous_manifest: Option<&'a Value>,
    /// Optional authorizing container paths JSON (`AuthorizingPaths` array of paths).
    pub authorizing_paths: Option<&'a Value>,
    /// Optional inline principal policy directory (`{ membershipAt, policies }`).
    pub principal_policies: Option<&'a Value>,
    /// Whether this verification is historical (`false` for live projection heads).
    pub historical: bool,
    /// Whether to enforce purge checkpoints and advance `access_manifest_checkpoints`.
    pub persist_checkpoint: bool,
    /// ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
}

fn extract_and_verify_bundle_event<'a>(
    bundle: &'a Value,
    label: &str,
    signer_public_key: &[u8],
) -> Result<(&'a Value, &'a Value, &'a Value, &'a str, String), SyncError> {
    let event_bundle = bundle
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event object")))?;
    let raw_event = event_bundle
        .get("event")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.event")))?;
    let raw_body = event_bundle
        .get("body")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.body")))?;
    let raw_manifest = bundle
        .get("manifest")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifest")))?;
    let expected_hash = bundle
        .get("manifestHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifestHash")))?;

    let ev_art = artifact_from_json(raw_event)?;
    let body_art = artifact_from_json(raw_body)?;
    let mut obligations = Obligations::new();
    let event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_val, ev_val]| {
            let verified_ev = verify_signed_access_event(
                AccessEventBody::Value(body_val),
                ev_val,
                signer_public_key,
                &mut obligations,
            )?;
            Ok(hex_lower(&verified_ev.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;
    Ok((raw_event, raw_body, raw_manifest, expected_hash, event_hash))
}

/// Cryptographically verifies a container access-manifest bundle (`event`
/// signature + body hash + state derivation + manifest hash), settling all
/// ML-DSA-87 obligations BEFORE returning or advancing
/// `access_manifest_checkpoints`.
///
/// # Errors
/// Returns [`SyncError`] on malformed bundle, ML-DSA-87 failure, keying refusal,
/// or local checkpoint rollback/equivocation.
pub fn verify_container_manifest_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &ContainerBundleVerificationContext<'_>,
) -> Result<VerifiedContainerManifestSummary, SyncError> {
    let (raw_event, raw_body, raw_manifest, expected_hash, event_hash) =
        extract_and_verify_bundle_event(ctx.bundle, "container", ctx.signer_public_key)?;

    let body_art = artifact_from_json(raw_body)?;
    let ev_ev_art =
        artifact_from_json(&crate::json_obj! { "eventHash": &event_hash, "event": raw_event })?;
    let manifest_art = artifact_from_json(raw_manifest)?;
    let prev_art = artifact_from_json(ctx.previous_manifest.unwrap_or(&Value::Null))?;
    let prev_path_art = artifact_from_json(ctx.previous_container_path.unwrap_or(&Value::Null))?;
    let parent_path_art = artifact_from_json(ctx.parent_container_path.unwrap_or(&Value::Null))?;
    let dest_path_art = artifact_from_json(
        ctx.destination_parent_container_path
            .unwrap_or(&Value::Null),
    )?;
    let pol_art = artifact_from_json(ctx.principal_policies.unwrap_or(&Value::Null))?;

    let summary = read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&ev_ev_art), "eventEvidence"),
            (Some(&prev_art), "previousManifest"),
            (Some(&prev_path_art), "previousContainerPath"),
            (Some(&parent_path_art), "parentContainerPath"),
            (Some(&dest_path_art), "destinationParentContainerPath"),
            (Some(&manifest_art), "manifest"),
            (Some(&pol_art), "principalPolicies"),
        ],
        |[
            body,
            event,
            prev,
            prev_p,
            parent_p,
            dest_p,
            manifest,
            policies,
        ]| {
            let verified = verify_container_access_manifest(&ContainerAccessManifestInput {
                body,
                event,
                previous_manifest: prev,
                previous_container_path: prev_p,
                parent_container_path: parent_p,
                destination_parent_container_path: dest_p,
                body_members: &[],
                expected_manifest_hash: Cited::Text(expected_hash),
                manifest,
                checkpoint: None,
                principal_policies: policies,
            })?;
            let st = &verified.derived.state;
            Ok((
                st.container_id.as_str().to_owned(),
                st.organization_id.as_str().to_owned(),
                st.epoch,
                hex_lower(&verified.manifest_hash),
                st.parent_container_id.map(|s| s.as_str().to_owned()),
                st.key.container_key_epoch_id.map(|s| s.as_str().to_owned()),
            ))
        },
    )??;

    let epoch = f64_to_u64(summary.2)?;
    if ctx.persist_checkpoint {
        let epoch_i64 = i64::try_from(epoch)
            .map_err(|_| SyncError::protocol("container manifest epoch exceeds i64"))?;
        let _ = advance_access_manifest_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: summary.1.clone(),
                object_id: summary.0.clone(),
                epoch: epoch_i64,
                manifest_hash: summary.3.clone(),
                updated_at: ctx.now_iso.to_owned(),
            },
        )?;
    }

    Ok(VerifiedContainerManifestSummary {
        container_id: summary.0,
        organization_id: summary.1,
        epoch,
        manifest_hash: summary.3,
        event_hash,
        parent_container_id: summary.4,
        container_key_epoch_id: summary.5,
    })
}

/// Cryptographically verifies a document link-set manifest bundle, settling all
/// ML-DSA-87 signature obligations BEFORE trusting output, refusing any document
/// already recorded in `document_purge_checkpoints`, and monotonically advancing
/// `access_manifest_checkpoints`.
///
/// # Errors
/// Returns [`SyncError`] on purged document, signature/keying refusal, or rollback.
pub fn verify_document_link_set_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &DocumentBundleVerificationContext<'_>,
) -> Result<VerifiedDocumentManifestSummary, SyncError> {
    if ctx.historical && ctx.persist_checkpoint {
        return Err(SyncError::protocol(
            "cannot persist head checkpoint when verifying historical document manifest",
        ));
    }
    let (raw_event, raw_body, raw_manifest, expected_hash, event_hash) =
        extract_and_verify_bundle_event(ctx.bundle, "document", ctx.signer_public_key)?;

    let body_art = artifact_from_json(raw_body)?;
    let evi_art = artifact_from_json(&crate::json_obj! {
        "event": crate::json_obj! { "eventHash": &event_hash, "event": raw_event },
        "previousManifest": ctx.previous_manifest.cloned().unwrap_or(Value::Null),
        "targetContainerPath": ctx.target_container_path,
        "principalPolicies": ctx.principal_policies.cloned().unwrap_or(Value::Null),
        "historical": ctx.historical,
    })?;
    let manifest_art = artifact_from_json(raw_manifest)?;
    let paths_art = match ctx.authorizing_paths {
        Some(paths) => artifact_from_json(paths)?,
        None => artifact_undefined(),
    };
    let path_hashes_art = artifact_undefined();

    let summary = read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&evi_art), "evidence"),
            (Some(&paths_art), "paths"),
            (Some(&path_hashes_art), "pathHashes"),
            (Some(&manifest_art), "manifest"),
        ],
        |[body, evi, paths, path_hashes, manifest]| {
            let verified = verify_document_link_set_manifest(&DocumentLinkSetManifestInput {
                body,
                evidence: evi,
                paths,
                path_hashes,
                expected_manifest_hash: Cited::Text(expected_hash),
                manifest: ReceivedManifest::Whole(manifest),
                checkpoint: None,
            })?;
            let st = &verified.derived.state;
            Ok((
                st.document_id.as_str().to_owned(),
                st.organization_id.as_str().to_owned(),
                st.epoch,
                hex_lower(&verified.manifest_hash),
                st.linked_container_ids
                    .iter()
                    .map(|id| id.as_str().to_owned())
                    .collect::<Vec<_>>(),
            ))
        },
    )??;

    let epoch = f64_to_u64(summary.2)?;
    if !ctx.historical && get_document_purge_checkpoint(storage, &summary.0)?.is_some() {
        return Err(SyncError::Protocol(format!(
            "refusing live projection for terminally purged document {}",
            summary.0
        )));
    }
    if ctx.persist_checkpoint {
        let epoch_i64 = i64::try_from(epoch)
            .map_err(|_| SyncError::protocol("document manifest epoch exceeds i64"))?;
        let _ = advance_access_manifest_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: summary.1.clone(),
                object_id: summary.0.clone(),
                epoch: epoch_i64,
                manifest_hash: summary.3.clone(),
                updated_at: ctx.now_iso.to_owned(),
            },
        )?;
    }

    Ok(VerifiedDocumentManifestSummary {
        document_id: summary.0,
        organization_id: summary.1,
        epoch,
        manifest_hash: summary.3,
        event_hash,
        linked_container_ids: summary.4,
    })
}

/// Cryptographically verifies a signed `DocumentContentKeyBundleResponse`
/// (including `signedBundle`, `predecessorBridge`, `sealedKeyring`, and
/// ML-DSA-87 signature obligations settled FIRST). It does not say who may sign
/// the bundle: use it on a bundle that this device signed itself.
///
/// # Errors
/// Returns [`SyncError`] on shape, signature, commitment, bridge, or keyring refusal.
pub fn verify_signed_document_content_key_bundle(
    bundle_response: &Value,
    signer_public_key: &[u8],
    expected_organization_id: &str,
    require_sealed_keyring: bool,
) -> Result<VerifiedDocumentKeyBundleSummary, SyncError> {
    verify_content_key_bundle_signature(
        bundle_response,
        signer_public_key,
        expected_organization_id,
        None,
        require_sealed_keyring,
    )
}

/// Verifies what a bundle's signature covers, not who may sign it: a served
/// bundle has to pass `verify_content_key_bundle`. A bundle that a non-rotating
/// `document.link` carried was signed for `expected_opening_manifest_hash`.
///
/// # Errors
/// Returns [`SyncError`] on shape, signature, commitment, bridge, or keyring refusal.
pub(super) fn verify_content_key_bundle_signature(
    bundle_response: &Value,
    signer_public_key: &[u8],
    expected_organization_id: &str,
    expected_opening_manifest_hash: Option<&str>,
    require_sealed_keyring: bool,
) -> Result<VerifiedDocumentKeyBundleSummary, SyncError> {
    let obj = bundle_response
        .as_object()
        .ok_or_else(|| SyncError::protocol("contentKeyBundle response must be a JSON object"))?;
    let document_id = obj
        .get("documentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing documentId"))?;
    let epoch_u64 = obj
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing positive contentKeyEpoch"))?;
    let epoch =
        u32::try_from(epoch_u64).map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let commitment = obj
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing contentKeyCommitment"))?;
    let link_set_hash = obj
        .get("linkSetManifestHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing linkSetManifestHash"))?;
    let signed_bundle = obj
        .get("signedBundle")
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))?;
    let expected_signed_hash = expected_opening_manifest_hash.unwrap_or(link_set_hash);

    let expected = crate::json_obj! {
            "expectedDocumentId": document_id,
            "expectedOrganizationId": expected_organization_id,
            "expectedContentKeyCommitment": commitment,
            "expectedLinkSetManifestHash": expected_signed_hash,
    };
    let bundle_art = artifact_from_json(signed_bundle)?;
    let expected_art = artifact_from_json(&expected)?;
    let bridge_art = artifact_from_json(obj.get("predecessorBridge").unwrap_or(&Value::Null))?;
    let keyring_art = artifact_from_json(obj.get("sealedKeyring").unwrap_or(&Value::Null))?;
    let req_kr_art = artifact_from_json(&Value::Bool(require_sealed_keyring))?;

    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&bundle_art), "signedBundle"),
            (Some(&expected_art), "expected"),
            (Some(&bridge_art), "predecessorBridge"),
            (Some(&keyring_art), "sealedKeyring"),
            (Some(&req_kr_art), "requireSealedKeyring"),
        ],
        |[bundle_v, exp_v, bridge_v, kr_v, req_kr_v]| {
            let verified = verify_document_content_key_bundle(
                &DocumentContentKeyBundleInput {
                    bundle: bundle_v,
                    signer_public_key,
                    expected: exp_v,
                    expected_content_key_epoch: f64::from(epoch),
                    predecessor_bridge: bridge_v,
                    sealed_keyring: kr_v,
                    require_sealed_keyring: req_kr_v,
                    sealed_text: SealedText::Whole,
                },
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.bundle_hash))
        },
    )?;
    // Settle ML-DSA-87 obligations BEFORE surfacing post-signature bridge/keyring refusals.
    verify_obligations(&obligations)?;
    let bundle_hash = res?;

    Ok(VerifiedDocumentKeyBundleSummary {
        document_id: document_id.to_owned(),
        organization_id: expected_organization_id.to_owned(),
        content_key_epoch: epoch,
        content_key_commitment: commitment.to_owned(),
        link_set_manifest_hash: link_set_hash.to_owned(),
        bundle_hash,
    })
}
