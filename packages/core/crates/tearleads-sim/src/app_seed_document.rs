//! Builds the signed documents an app world starts with, each with its first
//! encrypted update.

use serde_json::{Value, json};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::crdt::{
    create_document_with_peer_id, export_all_updates, get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget,
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_write::{
    WriteHeaderSignInput, random_uuid_v4, sign_write_header,
};

use crate::app_seed::{SeedObject, SeededContainer, Seeder, SignedManifest};
use crate::error::SimError;
use crate::rng::SimRng;
use crate::server_projections::SimSignedProjection;

/// A signed document with its first encrypted update.
#[derive(Debug, Clone)]
pub(crate) struct SeededDocument {
    pub(crate) id: String,
    pub(crate) manifest_hash: String,
    pub(crate) target_hash: String,
    pub(crate) first_update: Value,
    pub(crate) first_version_vector: String,
    pub(crate) signed: SimSignedProjection,
}

/// What a document holds when it is created.
pub(crate) enum SeedContent<'a> {
    /// A document of one kind, with its text.
    Document {
        kind: &'a str,
        text: &'a str,
    },
    FolderName(&'a str),
}

impl SeedContent<'_> {
    fn first_update(&self, rng: &mut SimRng) -> Result<Vec<u8>, SimError> {
        // Peer IDs of real devices are hashes, so a small one cannot collide.
        let peer_id = 1 + (rng.next_u64() >> 16);
        let doc = create_document_with_peer_id(peer_id).map_err(crdt)?;
        match self {
            Self::Document { kind, text } => {
                initialize_document_kind(&doc, kind).map_err(crdt)?;
                set_document_text(&doc, text).map_err(crdt)?;
            }
            Self::FolderName(name) => {
                doc.get_map("container")
                    .insert("name", *name)
                    .map_err(|err| SimError::Internal(err.to_string()))?;
                doc.commit();
            }
        }
        export_all_updates(&doc).map_err(crdt)
    }
}

fn crdt(err: impl std::fmt::Display) -> SimError {
    SimError::Internal(format!("seed document: {err}"))
}

/// A document's first content key, wrapped for its folder.
struct ContentKey {
    secret: [u8; 32],
    commitment: String,
    target_hash: String,
    wrap: DocumentContentKeyTargetEnvelopeWire,
}

impl Seeder<'_> {
    /// Creates a document in `container`.
    pub(crate) fn document(
        &mut self,
        id: &str,
        container: &SeededContainer,
        content: &SeedContent<'_>,
    ) -> Result<SeededDocument, SimError> {
        let key = self.content_key(id, container)?;
        let manifest = self.sign_manifest(
            SeedObject::Document(id),
            &json!({
                "blobRewraps": [],
                "eventType": "document.link",
                "containerId": container.id,
                "containerManifestHash": container.manifest_hash,
            }),
            &container.cited_path(),
            &json!({ "documentId": id, "linkedContainerIds": [container.id] }),
        )?;
        let projection = self.document_projection(id, container, &key, &manifest)?;
        let mut bundles = container.signed.bundles.clone();
        bundles.insert(manifest.hash.clone(), manifest.bundle);
        let mut document = SeededDocument {
            id: id.to_owned(),
            manifest_hash: manifest.hash,
            target_hash: key.target_hash,
            first_update: Value::Null,
            first_version_vector: String::new(),
            signed: SimSignedProjection {
                organization_id: self.author.organization_id.clone(),
                projection,
                bundles,
            },
        };
        self.sign_first_update(&mut document, container, &key.secret, content)?;
        Ok(document)
    }

    fn content_key(
        &mut self,
        id: &str,
        container: &SeededContainer,
    ) -> Result<ContentKey, SimError> {
        let mut secret = [0_u8; 32];
        tearleads_client::ports::RngPort::fill_bytes(self.rng, &mut secret)?;
        let wrap = wrap_document_dek_for_container(
            self.rng,
            &DocumentDekWrapTarget {
                document_id: id,
                content_key_epoch: 1,
                container_id: &container.id,
                container_manifest_hash: &container.manifest_hash,
                container_key_epoch_id: &container.key_epoch_id,
                container_key_epoch: 1,
                container_public_key_b64: &container.key_public,
            },
            &secret,
        )?;
        Ok(ContentKey {
            commitment: derive_document_content_key_commitment(id, 1, &secret)?,
            target_hash: compute_document_content_key_target_hash(&json!(
                [wrap.target_ref_json()]
            ))?,
            secret,
            wrap,
        })
    }

    /// Signs the content key bundle and returns the writer projection with it.
    fn document_projection(
        &mut self,
        id: &str,
        container: &SeededContainer,
        key: &ContentKey,
        manifest: &SignedManifest,
    ) -> Result<Value, SimError> {
        let key_bundle = sign_document_content_key_bundle(
            self.rng,
            &json!({
                "version": 1,
                "documentId": id,
                "organizationId": self.author.organization_id,
                "linkSetManifestHash": manifest.hash,
                "openingContainerManifestHashes": [container.manifest_hash],
                "authorizingManifestHashes": container.cited_path(),
                "contentKeyEpoch": 1,
                "contentKeyCommitment": key.commitment,
                "predecessorBridgeHash": Value::Null,
                "sealedKeyringHash": Value::Null,
                "signerUserId": self.author.signer_user_id,
                "signerDeviceId": self.author.signer_device_id,
                "signerKeyFingerprint": self.author.signer_key_fingerprint(),
                "signedAt": self.now_iso,
            }),
            &self.author.signer_secret_key,
        )?;
        Ok(json!({
            "documentId": id,
            "organizationId": self.author.organization_id,
            "documentManifest": manifest.hash,
            "documentManifestHistory": [],
            "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": [container.path_field("path")],
            "authorizingContainerPaths": [container.signed.projection],
            "linkedContainerPublicPaths": [],
            "documentKekTargets": {
                "documentId": id,
                "linkSetManifestHash": manifest.hash,
                "documentKeyTargetHash": key.target_hash,
                "linkedContainerManifestHashes": [container.manifest_hash],
                "linkedContainerKeyEpochIds": [container.key_epoch_id],
                "targets": [key.wrap.target_ref_json()],
            },
            "contentKeyBundle": {
                "documentId": id,
                "contentKeyEpoch": 1,
                "contentKeyCommitment": key.commitment,
                "linkSetManifestHash": manifest.hash,
                "targetHash": key.target_hash,
                "signedBundle": key_bundle.signed_bundle,
                "bundleHash": key_bundle.bundle_hash,
                "predecessorBridge": Value::Null,
                "sealedKeyring": Value::Null,
                "targets": [key.wrap.to_json()],
            },
        }))
    }

    fn sign_first_update(
        &mut self,
        document: &mut SeededDocument,
        container: &SeededContainer,
        dek: &[u8; 32],
        content: &SeedContent<'_>,
    ) -> Result<(), SimError> {
        let update_id = random_uuid_v4(self.rng)?;
        let plaintext = content.first_update(self.rng)?;
        let range = get_import_blob_metadata(&plaintext).map_err(crdt)?;
        let envelope = encrypt_document_loro_update(
            &PureRustBulkCrypto,
            self.rng,
            dek,
            &DocumentUpdateRecordMeta {
                organization_id: &self.author.organization_id,
                document_id: &document.id,
                content_key_epoch: 1,
                update_id: &update_id,
                partial_start_vv: &range.partial_start_version_vector,
                partial_end_vv: &range.partial_end_version_vector,
                dependency_vv: &range.dependency_version_vector,
            },
            &plaintext,
        )?;
        let header = sign_write_header(
            self.rng,
            &WriteHeaderSignInput {
                organization_id: &self.author.organization_id,
                object_kind: "document",
                object_id: &document.id,
                access_manifest_hash: &document.manifest_hash,
                content_key_epoch: 1,
                target_hash: &document.target_hash,
                content_record_id: &update_id,
                nonce_domain_hash: &envelope.nonce_domain_hash,
                metadata_hash: &envelope.metadata_hash,
                ciphertext_hash: &envelope.ciphertext_hash,
                dependency_manifest_hashes: &container.cited_path(),
                writer_user_id: &self.author.signer_user_id,
                writer_device_id: &self.author.signer_device_id,
                writer_public_key: &self.author.signer_public_key,
                signed_at: self.now_iso,
            },
            &self.author.signer_secret_key,
        )?;
        document.first_update = json!({
            "id": update_id,
            "documentId": document.id,
            "accessEpoch": 1,
            "authorFingerprint": self.author.signer_key_fingerprint(),
            "createdAt": self.now_iso,
            "dependencyVersionVector": range.dependency_version_vector,
            "partialStartVersionVector": range.partial_start_version_vector,
            "partialEndVersionVector": range.partial_end_version_vector,
            "plaintextHash": envelope.plaintext_hash,
            "encryptedData": envelope.encrypted_data,
            "writeHeader": header.header_json,
        });
        document.first_version_vector = range.partial_end_version_vector;
        Ok(())
    }
}
