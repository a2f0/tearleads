//! A document that one member writes, as the server serves it to another device.

#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, StoragePort};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::get_import_blob_metadata;
use crate::materializer::DocumentMaterializationInput;
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, compute_document_content_record_ciphertext_hash,
    encrypt_document_loro_update,
};
use crate::sync::device_chain::EpochSecretMap;
use crate::sync::document_pull::{
    AppliedPullPageOutcome, ApplyPulledPageInput, document_authorization_key,
    judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_wire::{
    DirectContainerAuthFixture, DocumentSyncPullPageWire, DocumentSyncResponseWire,
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::TestRng;

const ORGANIZATION: &str = "org-1";

/// A document of `org-1` that `writer-1` writes, and what a device needs to read it.
/// A test that reads it with something else changes a field.
pub(crate) struct WrittenDocument {
    id: &'static str,
    rng: TestRng,
    pub(crate) writer_public: Vec<u8>,
    pub(crate) writer_secret: Vec<u8>,
    pub(crate) deks: RecoveredDocumentDeks,
    pub(crate) writer_keys: WriterKeyMap,
    pub(crate) authorizations: StringMap<DocumentWriteAuthorizationEvidence>,
}

impl WrittenDocument {
    pub(crate) const DEK: [u8; 32] = [0x8a; 32];
    pub(crate) const WRITER: (&'static str, &'static str) = ("writer-1", "dev-1");

    pub(crate) fn new(id: &'static str, seed: u8) -> Self {
        let (writer_public, writer_secret) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        Self {
            id,
            rng: TestRng(seed),
            writer_keys: writer_keys(Self::WRITER.0, writer_public.clone()),
            writer_public,
            writer_secret,
            deks: first_dek(Self::DEK),
            authorizations: authorizations(id, "write"),
        }
    }

    /// `update` in the form in which the server serves it.
    pub(crate) fn seal(&mut self, update_id: &str, update: &[u8]) -> DocumentSyncUpdateWire {
        self.seal_with(update_id, update, |_| ())
    }

    /// [`Self::seal`] with a ciphertext that does not open, under a valid signature.
    pub(crate) fn seal_corrupt(
        &mut self,
        update_id: &str,
        update: &[u8],
    ) -> DocumentSyncUpdateWire {
        self.seal_with(update_id, update, |envelope| {
            let ciphertext = envelope["ciphertext"].as_str().unwrap();
            let mut ciphertext = decode_canonical_base64(ciphertext).unwrap();
            ciphertext[0] ^= 0xff;
            envelope["ciphertext"] = json!(encode_canonical_base64(&ciphertext));
        })
    }

    /// [`Self::seal`] where the writer signs the envelope as `change` leaves it.
    pub(crate) fn seal_with(
        &mut self,
        update_id: &str,
        update: &[u8],
        change: impl FnOnce(&mut Value),
    ) -> DocumentSyncUpdateWire {
        let (start, end, dependency) = get_import_blob_metadata(update)
            .map(|spans| {
                (
                    spans.partial_start_version_vector,
                    spans.partial_end_version_vector,
                    spans.dependency_version_vector,
                )
            })
            .unwrap_or_default();
        let meta = DocumentUpdateRecordMeta {
            organization_id: ORGANIZATION,
            document_id: self.id,
            content_key_epoch: 1,
            update_id,
            partial_start_vv: &start,
            partial_end_vv: &end,
            dependency_vv: &dependency,
        };
        let sealed = encrypt_document_loro_update(
            &PureRustBulkCrypto,
            &mut self.rng,
            &Self::DEK,
            &meta,
            update,
        )
        .unwrap();
        let mut envelope: Value = serde_json::from_str(&sealed.encrypted_data).unwrap();
        change(&mut envelope);
        let encrypted_data = serde_json::to_string(&envelope).unwrap();
        let signed = sign_write_header(
            &mut self.rng,
            &WriteHeaderSignInput {
                organization_id: ORGANIZATION,
                object_kind: "document",
                object_id: self.id,
                access_manifest_hash: &"3".repeat(64),
                content_key_epoch: 1,
                target_hash: &"5".repeat(64),
                content_record_id: update_id,
                nonce_domain_hash: &sealed.nonce_domain_hash,
                metadata_hash: &sealed.metadata_hash,
                ciphertext_hash: &compute_document_content_record_ciphertext_hash(&encrypted_data),
                dependency_manifest_hashes: &["1".repeat(64)],
                writer_user_id: Self::WRITER.0,
                writer_device_id: Self::WRITER.1,
                writer_public_key: &self.writer_public,
                signed_at: "2026-04-01T00:00:00.000Z",
            },
            &self.writer_secret,
        )
        .unwrap();
        DocumentSyncUpdateWire {
            id: update_id.to_owned(),
            document_id: self.id.to_owned(),
            access_epoch: 1,
            author_fingerprint: hex_lower(&sha256_bytes(&self.writer_public)),
            created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            dependency_version_vector: dependency,
            partial_start_version_vector: start,
            partial_end_version_vector: end,
            plaintext_hash: sealed.plaintext_hash,
            encrypted_data,
            write_header: signed.header_json,
            authorization_targets: None,
        }
    }

    /// The answer that holds `updates`, and no others before or after them.
    pub(crate) fn page(
        &self,
        commit_lsn: &str,
        updates: Vec<DocumentSyncUpdateWire>,
    ) -> DocumentSyncResponseWire {
        single_page_resp(self.id, commit_lsn, updates)
    }

    /// How a device that writes as peer 999 reads the first page into its note `local_id`.
    pub(crate) fn input<'a>(
        &'a self,
        local_id: &'a str,
        now_iso: &'a str,
    ) -> ApplyPulledPageInput<'a> {
        ApplyPulledPageInput {
            app_kind: "notes",
            local_id,
            organization_id: ORGANIZATION,
            own_peer_id: 999,
            deks: &self.deks,
            writer_public_keys: &self.writer_keys,
            document_authorizations: &self.authorizations,
            is_first_page: true,
            sent_processed_cursor: None,
            rebuild_budget_bytes: None,
            new_row_salt: None,
            projection_metadata: None,
            now_iso,
        }
    }

    /// The note `local_id` in the folder `container_id`.
    pub(crate) const fn placed_in<'a>(
        &self,
        container_id: &'a str,
        local_id: &'a str,
        updated_at: &'a str,
    ) -> DocumentMaterializationInput<'a> {
        DocumentMaterializationInput {
            local_id,
            document_id: Some(self.id),
            container_id: Some(container_id),
            organization_id: Some(ORGANIZATION),
            icon: None,
            updated_at,
        }
    }

    pub(crate) fn pull(
        &self,
        db: &mut impl StoragePort,
        page: &DocumentSyncResponseWire,
        local_id: &str,
        now_iso: &str,
    ) -> Result<AppliedPullPageOutcome, SyncError> {
        self.pull_through(&PureRustBulkCrypto, db, page, local_id, now_iso)
    }

    pub(crate) fn pull_through(
        &self,
        crypto: &impl BulkCryptoPort,
        db: &mut impl StoragePort,
        page: &DocumentSyncResponseWire,
        local_id: &str,
        now_iso: &str,
    ) -> Result<AppliedPullPageOutcome, SyncError> {
        judge_and_apply_pulled_document_page(db, crypto, page, &self.input(local_id, now_iso))
    }
}

/// The key `dek` as that of a document's first epoch.
pub(crate) fn first_dek(dek: [u8; 32]) -> RecoveredDocumentDeks {
    RecoveredDocumentDeks {
        by_epoch: EpochSecretMap::from([(1, Zeroizing::new(dek))]),
    }
}

/// `public_key` as the key that `user_id` signs with on `dev-1`.
pub(crate) fn writer_keys(user_id: &str, public_key: Vec<u8>) -> WriterKeyMap {
    let fingerprint = hex_lower(&sha256_bytes(&public_key));
    let device_id = WrittenDocument::WRITER.1;
    let writer = WriterKeyIdentity::new(user_id, device_id, &fingerprint);
    WriterKeyMap::from([(writer, public_key)])
}

/// Access of `access_level` for `writer-1`, through the folder that holds the document.
pub(crate) fn authorizations(
    document_id: &str,
    access_level: &str,
) -> StringMap<DocumentWriteAuthorizationEvidence> {
    let (manifest, target, folder) = ("3".repeat(64), "5".repeat(64), "1".repeat(64));
    let through = DirectContainerAuthFixture::new(
        document_id,
        ORGANIZATION,
        &manifest,
        &target,
        "ctr-auth-1",
        &folder,
    );
    let grant = json!({
        "accessLevel": access_level,
        "subjectId": WrittenDocument::WRITER.0,
        "subjectType": "user",
    });
    let evidence = DocumentWriteAuthorizationEvidence::single_direct_container(&through, &[grant]);
    StringMap::from([(document_authorization_key(&manifest, &target), evidence)])
}

pub(crate) fn single_page_resp(
    document_id: &str,
    commit_lsn: &str,
    updates: Vec<DocumentSyncUpdateWire>,
) -> DocumentSyncResponseWire {
    DocumentSyncResponseWire {
        document_id: document_id.to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some(commit_lsn.to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count: i64::try_from(updates.len()).unwrap(),
            through_update_id: updates.last().map(|update| update.id.clone()),
            ..DocumentSyncPullPageWire::default()
        },
        updates,
    }
}
