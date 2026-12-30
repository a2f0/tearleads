//! Metadata document create plan paired with `POST /containers/with-metadata-document`.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::RngPort;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_dek::derive_document_content_key_commitment;
use super::super::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use super::super::document_write::random_uuid_v4;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use super::plan_create::ContainerCreatePlan;
use super::plan_helpers::{
    path_refs_from_bundles, read_projection_leaf, unique_sorted_path_hashes,
};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

/// Authored metadata document create plan paired with `POST /containers/with-metadata-document`.
pub struct MetadataDocumentCreatePlan {
    /// Metadata document ID.
    pub document_id: String,
    /// Freshly minted 32-byte metadata DEK (zeroized on drop).
    pub document_dek: Zeroizing<[u8; 32]>,
    /// Canonical 64-hex `eventHash`.
    pub event_hash: String,
    /// Canonical 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// Canonical 64-hex `bundleDigest` for ack verification.
    pub bundle_digest: String,
    /// Canonical 64-hex `targetHash`.
    pub target_hash: String,
    /// Complete full access-manifest bundle JSON for local verified cache persistence.
    pub manifest_bundle: Value,
    /// Complete `DocumentCreateBaseRequest` JSON.
    pub request: Value,
}

impl fmt::Debug for MetadataDocumentCreatePlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MetadataDocumentCreatePlan")
            .field("document_id", &self.document_id)
            .field("manifest_hash", &self.manifest_hash)
            .field("document_dek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Builds a signed epoch-1 metadata document create plan wrapped to `container_plan`.
///
/// # Errors
/// Returns [`SyncError`] on signing, DEK wrapping, or RNG failure.
pub(crate) fn build_metadata_document_create_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    container_plan: &ContainerCreatePlan,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<MetadataDocumentCreatePlan, SyncError> {
    let leaf = read_projection_leaf(&container_plan.writer_projection)?;
    let document_id = container_plan.head.metadata_document_id.clone();
    let mut document_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *document_dek)?;
    let commitment = derive_document_content_key_commitment(&document_id, 1, &document_dek)?;
    let envelope = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: &document_id,
            content_key_epoch: 1,
            container_id: leaf.container_id,
            container_manifest_hash: leaf.manifest_hash,
            container_key_epoch_id: leaf.key_epoch_id,
            container_key_epoch: leaf.key_epoch,
            container_public_key_b64: leaf.key_public_key,
        },
        &document_dek,
    )?;
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![envelope.target_ref_json()]))?;
    let dep_hashes = unique_sorted_path_hashes(&[leaf.path])?;
    let body = crate::json_obj! {
        "blobRewraps": crate::json_arr![],
        "eventType": "document.link",
        "containerId": leaf.container_id,
        "containerManifestHash": leaf.manifest_hash,
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: &document_id,
            organization_id: leaf.organization_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "documentId": &document_id,
        "organizationId": leaf.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": crate::json_arr![leaf.container_id],
    })?;
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &crate::json_obj! {
            "version": 1,
            "documentId": &document_id,
            "organizationId": leaf.organization_id,
            "linkSetManifestHash": &derived.manifest_hash,
            "openingContainerManifestHashes": crate::json_arr![leaf.manifest_hash],
            "authorizingManifestHashes": dep_hashes,
            "contentKeyEpoch": 1,
            "contentKeyCommitment": &commitment,
            "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": &author.signer_user_id,
            "signerDeviceId": &author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(),
            "signedAt": signed_at,
        },
        &author.signer_secret_key,
    )?;
    assemble_metadata_plan(
        document_id,
        document_dek,
        &commitment,
        target_hash,
        &envelope.to_json(),
        &body,
        &signed.event,
        signed.event_hash,
        &derived.manifest,
        derived.manifest_hash,
        &derived.state,
        &signed_bundle.signed_bundle,
        &path_refs_from_bundles(leaf.path)?,
    )
}

#[allow(clippy::too_many_arguments)]
fn assemble_metadata_plan(
    document_id: String,
    document_dek: Zeroizing<[u8; 32]>,
    commitment: &str,
    target_hash: String,
    envelope_json: &Value,
    body: &Value,
    event: &Value,
    event_hash: String,
    manifest: &Value,
    manifest_hash: String,
    state: &Value,
    signed_bundle: &Value,
    target_path_refs: &[Value],
) -> Result<MetadataDocumentCreatePlan, SyncError> {
    let manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! { "body": body, "event": event, "eventHash": &event_hash },
        "manifest": manifest,
        "manifestHash": &manifest_hash,
        "state": state,
    };
    let bundle_digest = compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(
        &manifest_bundle,
    )?)?;
    let request = crate::json_obj! {
        "body": body,
        "event": event,
        "expectedManifestHash": &manifest_hash,
        "targetContainerPathRefs": target_path_refs,
        "contentKeyBundle": crate::json_obj! {
            "contentKeyCommitment": commitment,
            "contentKeyEpoch": 1,
            "linkSetManifestHash": &manifest_hash,
            "predecessorBridge": Value::Null,
            "sealedKeyring": Value::Null,
            "signedBundle": signed_bundle,
            "targetHash": &target_hash,
            "targets": crate::json_arr![envelope_json],
        },
    };
    Ok(MetadataDocumentCreatePlan {
        document_id,
        document_dek,
        event_hash,
        manifest_hash,
        bundle_digest,
        target_hash,
        manifest_bundle,
        request,
    })
}
