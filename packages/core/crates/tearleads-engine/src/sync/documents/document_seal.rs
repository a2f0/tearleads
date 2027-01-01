//! Encrypts and signs one local update of a document, ready for the server.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use zeroize::Zeroizing;

use crate::crdt::{decode_base64, get_import_blob_metadata};
use crate::sync::SyncError;
use crate::sync::documents::document_sync_wire::DocumentOutgoingUpdateWire;
use crate::sync::documents::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::keys::crypto_records::{DocumentUpdateRecordMeta, encrypt_document_loro_update};

/// The document that updates are sealed for, and who writes them.
pub(in crate::sync) struct UpdateSeal<'a> {
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) content_key_epoch: u32,
    pub(in crate::sync) dek: &'a [u8; 32],
    pub(in crate::sync) link_set_manifest_hash: &'a str,
    pub(in crate::sync) target_hash: &'a str,
    pub(in crate::sync) dependency_manifest_hashes: &'a [String],
    pub(in crate::sync) writer_user_id: &'a str,
    pub(in crate::sync) writer_device_id: &'a str,
    pub(in crate::sync) writer_public_key: &'a [u8],
    pub(in crate::sync) writer_secret_key: &'a [u8],
    pub(in crate::sync) signed_at: &'a str,
}

/// An update that is ready to send, and the key that signed its header.
pub(in crate::sync) struct SealedUpdate {
    pub(in crate::sync) wire: DocumentOutgoingUpdateWire,
    pub(in crate::sync) writer_key_fingerprint: String,
}

impl UpdateSeal<'_> {
    /// Encrypts the base64 `update_data` as `update_id`, and signs its write header.
    pub(in crate::sync) fn seal<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
        &self,
        crypto: &C,
        rng: &mut R,
        update_id: &str,
        update_data: &str,
    ) -> Result<SealedUpdate, SyncError> {
        let raw_bytes = Zeroizing::new(decode_base64(update_data)?);
        let versions = get_import_blob_metadata(&raw_bytes)?;
        let enc = encrypt_document_loro_update(
            crypto,
            rng,
            self.dek,
            &DocumentUpdateRecordMeta {
                organization_id: self.organization_id,
                document_id: self.document_id,
                content_key_epoch: self.content_key_epoch,
                update_id,
                partial_start_vv: &versions.partial_start_version_vector,
                partial_end_vv: &versions.partial_end_version_vector,
                dependency_vv: &versions.dependency_version_vector,
            },
            &raw_bytes,
        )?;
        let header = sign_write_header(
            rng,
            &WriteHeaderSignInput {
                organization_id: self.organization_id,
                object_kind: "document",
                object_id: self.document_id,
                access_manifest_hash: self.link_set_manifest_hash,
                content_key_epoch: self.content_key_epoch,
                target_hash: self.target_hash,
                content_record_id: update_id,
                nonce_domain_hash: &enc.nonce_domain_hash,
                metadata_hash: &enc.metadata_hash,
                ciphertext_hash: &enc.ciphertext_hash,
                dependency_manifest_hashes: self.dependency_manifest_hashes,
                writer_user_id: self.writer_user_id,
                writer_device_id: self.writer_device_id,
                writer_public_key: self.writer_public_key,
                signed_at: self.signed_at,
            },
            self.writer_secret_key,
        )?
        .header_json;
        let writer_key_fingerprint = header
            .get("writerKeyFingerprint")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        Ok(SealedUpdate {
            wire: DocumentOutgoingUpdateWire {
                id: update_id.to_owned(),
                dependency_version_vector: versions.dependency_version_vector,
                partial_start_version_vector: versions.partial_start_version_vector,
                partial_end_version_vector: versions.partial_end_version_vector,
                plaintext_hash: enc.plaintext_hash,
                encrypted_data: enc.encrypted_data,
                write_header: header,
            },
            writer_key_fingerprint,
        })
    }
}
