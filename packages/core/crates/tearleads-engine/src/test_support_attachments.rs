//! Signed attachment listing fixtures for `tearleads-engine` tests.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};

use crate::sync::attachments::{
    AttachmentEventSignInput, AttachmentEventSigner, BlobAccessManifestInput,
    BlobContentKeyTargetRef, BlobEncryptionPlan, BlobWriteHeaderSignInput,
    compute_blob_access_manifest_hash, compute_blob_target_hash, sign_blob_attachment_bind_event,
    sign_blob_attachment_write_header, wrap_blob_content_key_targets,
};
use crate::sync::ids::{BlobId, OrganizationId};

use super::{AttachmentTestFixture, TestRng};

/// The folder that an attachment is bound in, and who signs for it.
pub(crate) struct AttachmentPlace<'a> {
    pub(crate) signer: AttachmentEventSigner<'a>,
    pub(crate) organization_id: &'a str,
    pub(crate) container_id: &'a str,
    pub(crate) container_key_epoch_id: &'a str,
    pub(crate) container_public_key: &'a [u8],
    /// Optional additional linked folders `(container_id, manifest_hash, key_epoch_id, public_key)`.
    pub(crate) extra_targets: &'a [(&'a str, &'a str, &'a str, &'a [u8])],
}

pub(crate) fn blob_kek_targets_json(
    blob_id: &str,
    organization_id: &str,
    binding_id: &str,
    doc_mh: &str,
    targets: &[BlobContentKeyTargetRef],
) -> (Value, String) {
    let mut linked_mhs: Vec<String> = targets
        .iter()
        .map(|t| t.container_manifest_hash.clone())
        .collect();
    let mut linked_kes: Vec<String> = targets
        .iter()
        .map(|t| t.container_key_epoch_id.clone())
        .collect();
    linked_mhs.sort_unstable();
    linked_kes.sort_unstable();
    let target_hash = compute_blob_target_hash(targets).unwrap();
    let active_bindings = [binding_id.to_owned()];
    let doc_mhs = [doc_mh.to_owned()];
    let blob_mh = compute_blob_access_manifest_hash(&BlobAccessManifestInput {
        blob_id: BlobId::new(blob_id),
        organization_id: OrganizationId::new(organization_id),
        active_binding_ids: &active_bindings,
        document_manifest_hashes: &doc_mhs,
        linked_container_manifest_hashes: &linked_mhs,
        linked_container_key_epoch_ids: &linked_kes,
        blob_key_target_hash: &target_hash,
    })
    .unwrap();
    let projection = json!({
        "blobId": blob_id,
        "organizationId": organization_id,
        "activeBindingIds": &active_bindings,
        "documentManifestHashes": &doc_mhs,
        "linkedContainerManifestHashes": &linked_mhs,
        "linkedContainerKeyEpochIds": &linked_kes,
        "blobKeyTargetHash": target_hash,
        "blobAccessManifestHash": &blob_mh,
    });
    (projection, blob_mh)
}

/// Identifiers for one attachment binding in [`AttachmentPlace::listing`] and
/// [`build_signed_attachment_summary_json`].
#[derive(Clone, Copy)]
pub(crate) struct AttachmentBindingIds<'a> {
    pub(crate) blob: &'a str,
    pub(crate) binding: &'a str,
    pub(crate) document: &'a str,
    pub(crate) slot: &'a str,
}

impl<'a> AttachmentBindingIds<'a> {
    pub(crate) const fn new(
        blob: &'a str,
        binding: &'a str,
        document: &'a str,
        slot: &'a str,
    ) -> Self {
        Self {
            blob,
            binding,
            document,
            slot,
        }
    }
}

impl AttachmentPlace<'_> {
    fn target_refs(
        &self,
        binding_id: &str,
        document_id: &str,
        ctr_mh: &str,
    ) -> (
        Vec<BlobContentKeyTargetRef>,
        tearleads_core::canonical::StringMap<Vec<u8>>,
    ) {
        let mut targets = Vec::new();
        let mut pks = tearleads_core::canonical::StringMap::new();
        let first = [(
            self.container_id,
            ctr_mh,
            self.container_key_epoch_id,
            self.container_public_key,
        )];
        for &(cid, mh, ke_id, pk) in first.iter().chain(self.extra_targets.iter()) {
            targets.push(BlobContentKeyTargetRef {
                binding_id: binding_id.to_owned(),
                document_id: document_id.to_owned(),
                container_id: cid.to_owned(),
                container_manifest_hash: mh.to_owned(),
                container_key_epoch_id: ke_id.to_owned(),
                container_key_epoch: 1,
            });
            pks.insert(ke_id.to_owned(), pk.to_vec());
        }
        (targets, pks)
    }

    /// The server's list of one attachment, signed in `self`.
    pub(crate) fn listing(
        &self,
        rng: &mut TestRng,
        ids: AttachmentBindingIds<'_>,
        (doc_mh, ctr_mh): (&str, &str),
        (content_key, plan): (&[u8; 32], &BlobEncryptionPlan),
    ) -> Value {
        let organization_id = self.organization_id;
        let (targets, pks) = self.target_refs(ids.binding, ids.document, ctr_mh);
        let (write_authorization, blob_mh) =
            blob_kek_targets_json(ids.blob, organization_id, ids.binding, doc_mh, &targets);
        let target_hash = write_authorization["blobKeyTargetHash"]
            .as_str()
            .unwrap()
            .to_owned();
        let wrapped =
            wrap_blob_content_key_targets(rng, ids.blob, 1, content_key, &targets, &pks).unwrap();
        let bind_ev = sign_blob_attachment_bind_event(
            rng,
            &self.signer,
            &AttachmentEventSignInput {
                event_id: "ev-ct-1",
                organization_id,
                binding_id: ids.binding,
                blob_id: ids.blob,
                document_id: ids.document,
                slot_id: ids.slot,
                document_manifest_hash: doc_mh,
                authorizing_container_manifest_hashes: &[ctr_mh.to_owned()],
                signed_at: "2026-04-01T00:00:00.000Z",
            },
            None,
        )
        .unwrap();
        let hdr = sign_blob_attachment_write_header(
            rng,
            &self.signer,
            &BlobWriteHeaderSignInput {
                organization_id,
                blob_id: ids.blob,
                blob_access_manifest_hash: &blob_mh,
                content_key_epoch: 1,
                target_hash: &target_hash,
                nonce_domain_hash: &plan.nonce_domain_hash,
                metadata_hash: &plan.metadata_hash,
                encrypted_sha256: &plan.encrypted_sha256,
                authorizing_container_manifest_hashes: &[ctr_mh.to_owned()],
                signed_at: "2026-04-01T00:00:00.000Z",
            },
        )
        .unwrap();
        let mut blob_kek_targets = write_authorization.clone();
        blob_kek_targets["targets"] = Value::Array(
            targets
                .iter()
                .map(BlobContentKeyTargetRef::to_json)
                .collect(),
        );
        json!({ "attachments": [{
            "bindingId": ids.binding,
            "blobId": ids.blob,
            "slotId": ids.slot,
            "previousBindingId": Value::Null,
            "documentManifestHash": doc_mh,
            "bindingEvent": {
                "event": bind_ev.event_json,
                "body": bind_ev.body_json,
                "eventHash": bind_ev.event_hash,
            },
            "writeHeader": hdr.header_json,
            "blobKekTargets": blob_kek_targets,
            "writeAuthorization": write_authorization,
            "contentKeyBundle": {
                "contentKeyEpoch": 1,
                "targetHash": target_hash,
                "targets": wrapped,
            },
        }] })
    }
}

pub(crate) fn build_signed_attachment_summary_json(
    fx: &AttachmentTestFixture,
    rng: &mut TestRng,
    ids: AttachmentBindingIds<'_>,
    manifests: (&str, &str),
    payload: (&[u8; 32], &BlobEncryptionPlan),
) -> Value {
    AttachmentPlace {
        signer: fx.signer(),
        organization_id: "org-1",
        container_id: "ctr-1",
        container_key_epoch_id: "cke-1",
        container_public_key: &fx.kem_pk,
        extra_targets: &[],
    }
    .listing(rng, ids, manifests, payload)
}

/// Test-only specification for [`crate::sync::document_sync_wire::DocumentWriteAuthorizationEvidence::single_direct_container`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct DirectContainerAuthFixture<'a> {
    pub(crate) document_id: crate::sync::ids::DocumentId<'a>,
    pub(crate) organization_id: crate::sync::ids::OrganizationId<'a>,
    pub(crate) document_manifest_hash: &'a str,
    pub(crate) document_target_hash: &'a str,
    pub(crate) container_id: crate::sync::ids::ContainerId<'a>,
    pub(crate) container_manifest_hash: &'a str,
}

impl<'a> DirectContainerAuthFixture<'a> {
    #[must_use]
    pub(crate) const fn new(
        document_id: &'a str,
        organization_id: &'a str,
        document_manifest_hash: &'a str,
        document_target_hash: &'a str,
        container_id: &'a str,
        container_manifest_hash: &'a str,
    ) -> Self {
        Self {
            document_id: crate::sync::ids::DocumentId::new(document_id),
            organization_id: crate::sync::ids::OrganizationId::new(organization_id),
            document_manifest_hash,
            document_target_hash,
            container_id: crate::sync::ids::ContainerId::new(container_id),
            container_manifest_hash,
        }
    }
}

impl crate::sync::document_sync_wire::DocumentWriteAuthorizationEvidence {
    #[must_use]
    pub(crate) fn single_direct_write_user(
        document_id: &str,
        organization_id: &str,
        document_manifest_hash: &str,
        document_target_hash: &str,
        container_id: &str,
        container_manifest_hash: &str,
        user_id: &str,
    ) -> Self {
        let spec = DirectContainerAuthFixture::new(
            document_id,
            organization_id,
            document_manifest_hash,
            document_target_hash,
            container_id,
            container_manifest_hash,
        );
        Self::single_direct_container(
            &spec,
            &[json!({
                "subjectType": "user",
                "subjectId": user_id,
                "accessLevel": "write",
            })],
        )
    }
}
