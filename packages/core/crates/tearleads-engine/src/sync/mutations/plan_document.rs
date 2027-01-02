//! The signed first state of a new document: its content key, wrapped for the folder that it
//! is created in, its `document.link` event and its link set.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_dek::derive_document_content_key_commitment;
use super::super::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget, UnsignedDocumentContentKeyBundle,
    wrap_document_dek_for_container,
};
use super::super::document_write::{DocumentCreatePlanExpectation, random_uuid_v4};
use super::super::ids::{DocumentId, ManifestHash, OrganizationId};
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use super::plan_create::ContainerCreatePlan;
use crate::sync::folders::folder_key_currency::new_document::{
    VerifiedTargetContainer, extract_target_container,
};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

/// A signed new document, for `POST /documents` or, as the metadata document of a new
/// container, for `POST /containers/with-metadata-document`.
pub struct DocumentCreatePlan {
    /// Document ID.
    pub document_id: String,
    /// Freshly minted 32-byte document DEK (zeroized on drop).
    pub document_dek: Zeroizing<[u8; 32]>,
    /// Canonical 64-hex `eventHash`.
    pub event_hash: String,
    /// Canonical 64-hex link-set `manifestHash`.
    pub manifest_hash: String,
    /// Canonical 64-hex `bundleDigest` for ack verification.
    pub bundle_digest: String,
    /// Canonical 64-hex `targetHash`.
    pub target_hash: String,
    /// Complete access-manifest bundle JSON.
    pub manifest_bundle: Value,
    /// The access-manifest bundle as the server serves it.
    pub served_bundle: Value,
    /// Complete `DocumentCreateBaseRequest` JSON.
    pub request: Value,
    /// The first update that is sent with the document, if any.
    pub seed_update_id: Option<String>,
}

tearleads_core::debug_fields! { DocumentCreatePlan {
    document_id, seed_update_id, manifest_hash, document_dek: "[REDACTED]", ..
} }

impl DocumentCreatePlan {
    /// What the server has to acknowledge.
    #[must_use]
    pub fn expectation(&self) -> DocumentCreatePlanExpectation<'_> {
        DocumentCreatePlanExpectation {
            expected_document_id: &self.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &self.bundle_digest,
            expected_event_hash: &self.event_hash,
            expected_manifest_hash: &self.manifest_hash,
            expected_target_hash: &self.target_hash,
            expected_seed_update_id: self.seed_update_id.as_deref(),
        }
    }

    /// Sends `initial_sync`, which holds the update `update_id`, with the document.
    pub(crate) fn set_initial_sync(&mut self, update_id: &str, initial_sync: Value) {
        if let Some(request) = self.request.as_object_mut() {
            let _ = request.insert("initialSync".to_owned(), initial_sync);
        }
        self.seed_update_id = Some(update_id.to_owned());
    }
}

/// The first content key of a document, wrapped for its folder.
struct NewDocumentKey {
    dek: Zeroizing<[u8; 32]>,
    commitment: String,
    envelope: DocumentContentKeyTargetEnvelopeWire,
    target_hash: String,
}

impl NewDocumentKey {
    fn mint<R: RngPort + ?Sized>(
        rng: &mut R,
        folder: &VerifiedTargetContainer,
        document_id: &str,
    ) -> Result<Self, SyncError> {
        // Refuses an outdated folder key before it draws anything.
        let container_public_key_b64 = folder.public_key.for_wrapping()?;
        let mut dek = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *dek)?;
        let commitment = derive_document_content_key_commitment(document_id, 1, &dek)?;
        let target = DocumentDekWrapTarget {
            document_id,
            content_key_epoch: 1,
            container_id: &folder.container_id,
            container_manifest_hash: &folder.ctr_mh,
            container_key_epoch_id: &folder.ctr_ke_id,
            container_key_epoch: folder.ctr_ke,
            container_public_key_b64,
        };
        let envelope = wrap_document_dek_for_container(rng, &target, &dek)?;
        let wrapped = std::slice::from_ref(&envelope);
        Ok(Self {
            target_hash: DocumentContentKeyTargetEnvelopeWire::compute_target_hash(wrapped)?,
            dek,
            commitment,
            envelope,
        })
    }
}

/// Plans the metadata document of the container that `container_plan` makes.
///
/// # Errors
/// Those of [`build_new_document_plan`].
pub(crate) fn build_metadata_document_create_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    container_plan: &ContainerCreatePlan,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<DocumentCreatePlan, SyncError> {
    let folder = extract_target_container(&container_plan.writer_projection)?;
    let document_id = Some(container_plan.head.metadata_document_id.as_str());
    build_new_document_plan(rng, author, &folder, document_id, signed_at)
}

/// Plans a new document in `folder`, with a fresh ID unless `document_id` gives one.
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairRequired`] if the folder's key has to be renewed
/// first, and [`SyncError`] on signing, DEK wrapping, or RNG failure.
pub(crate) fn build_new_document_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    author: &ContainerMutationAuthor,
    folder: &VerifiedTargetContainer,
    document_id: Option<&str>,
    signed_at: &str,
) -> Result<DocumentCreatePlan, SyncError> {
    let document_id = match document_id {
        Some(id) => id.to_owned(),
        None => random_uuid_v4(rng)?,
    };
    let key = NewDocumentKey::mint(rng, folder, &document_id)?;
    let body = crate::json_obj! {
        "blobRewraps": crate::json_arr![],
        "eventType": "document.link",
        "containerId": &folder.container_id,
        "containerManifestHash": &folder.ctr_mh,
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: &document_id,
            organization_id: &folder.org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &folder.dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "documentId": &document_id,
        "organizationId": &folder.org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": crate::json_arr![&folder.container_id],
    })?;
    let signed_bundle = UnsignedDocumentContentKeyBundle {
        document_id: DocumentId::new(&document_id),
        organization_id: OrganizationId::new(&folder.org_id),
        link_set_manifest_hash: ManifestHash::new(&derived.manifest_hash),
        opening_container_manifest_hashes: std::slice::from_ref(&folder.ctr_mh),
        authorizing_manifest_hashes: &folder.dep_hashes,
        content_key_epoch: 1,
        content_key_commitment: &key.commitment,
        predecessor_bridge_hash: None,
        sealed_keyring_hash: None,
        signer_user_id: &author.signer_user_id,
        signer_device_id: &author.signer_device_id,
        signer_key_fingerprint: &author.signer_key_fingerprint(),
        signed_at,
    }
    .sign(rng, &author.signer_secret_key)?;
    let request = crate::json_obj! {
        "body": &body,
        "event": &signed.event,
        "expectedManifestHash": &derived.manifest_hash,
        "targetContainerPathRefs": &folder.target_path_refs,
        "contentKeyBundle": crate::json_obj! {
            "contentKeyCommitment": key.commitment,
            "contentKeyEpoch": 1,
            "linkSetManifestHash": &derived.manifest_hash,
            "predecessorBridge": Value::Null,
            "sealedKeyring": Value::Null,
            "signedBundle": signed_bundle.signed_bundle,
            "targetHash": &key.target_hash,
            "targets": crate::json_arr![key.envelope.to_json()],
        },
    };
    let manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! {
            "body": body,
            "event": signed.event,
            "eventHash": &signed.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": &derived.manifest_hash,
        "state": derived.state,
    };
    let served_bundle = to_served_access_manifest_bundle(&manifest_bundle)?;
    Ok(DocumentCreatePlan {
        document_id,
        document_dek: key.dek,
        event_hash: signed.event_hash,
        manifest_hash: derived.manifest_hash,
        bundle_digest: compute_access_manifest_bundle_digest(&served_bundle)?,
        target_hash: key.target_hash,
        manifest_bundle,
        served_bundle,
        request,
        seed_update_id: None,
    })
}
