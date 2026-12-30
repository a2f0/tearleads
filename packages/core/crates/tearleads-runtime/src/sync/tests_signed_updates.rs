//! Updates that somebody signs for a note, as the server would serve them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::crdt::{
    create_document_with_peer_id, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_write::{WriteHeaderSignInput, sign_write_header};

use crate::host_bridge::HostRng;
use crate::sync::tests_live_sync_fixtures::{DocProjectionFixture, LiveActor};
use crate::test_host::NativeCallbackHost;

/// The whole of a new note with `text`, written with the peer `peer_id`.
pub(crate) fn note_written_by_peer(peer_id: u64, text: &str) -> Vec<u8> {
    let doc = create_document_with_peer_id(peer_id).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    export_updates_since(&doc, None).unwrap()
}

/// Seals `plaintext` for the note and signs it as `actor`.
pub(crate) fn sign_remote_update(
    host: &NativeCallbackHost,
    org_id: &str,
    document_id: &str,
    update_id: &str,
    plaintext: &[u8],
    actor: &LiveActor,
    fixture: &DocProjectionFixture,
) -> Value {
    let mut rng = HostRng::new(host);
    let vv = get_import_blob_metadata(plaintext).unwrap();
    let env = encrypt_document_loro_update(
        &tearleads_engine::blobs::PureRustBulkCrypto,
        &mut rng,
        &fixture.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: org_id,
            document_id,
            content_key_epoch: 1,
            update_id,
            partial_start_vv: &vv.partial_start_version_vector,
            partial_end_vv: &vv.partial_end_version_vector,
            dependency_vv: &vv.dependency_version_vector,
        },
        plaintext,
    )
    .unwrap();
    let signed = sign_write_header(
        &mut rng,
        &WriteHeaderSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: document_id,
            access_manifest_hash: &fixture.doc_manifest_hash,
            content_key_epoch: 1,
            target_hash: &fixture.target_hash,
            content_record_id: update_id,
            nonce_domain_hash: &env.nonce_domain_hash,
            metadata_hash: &env.metadata_hash,
            ciphertext_hash: &env.ciphertext_hash,
            dependency_manifest_hashes: &fixture.authorizing_hashes,
            writer_user_id: &actor.author.signer_user_id,
            writer_device_id: &actor.author.signer_device_id,
            writer_public_key: &actor.author.signer_public_key,
            signed_at: "2026-04-07T00:00:05.000Z",
        },
        &actor.author.signer_secret_key,
    )
    .unwrap();
    json!({
        "id": update_id,
        "documentId": document_id,
        "accessEpoch": 1,
        "authorFingerprint": actor.signer_fp,
        "createdAt": "2026-04-07T00:00:05.000Z",
        "dependencyVersionVector": vv.dependency_version_vector,
        "partialStartVersionVector": vv.partial_start_version_vector,
        "partialEndVersionVector": vv.partial_end_version_vector,
        "plaintextHash": env.plaintext_hash,
        "encryptedData": env.encrypted_data,
        "writeHeader": signed.header_json,
    })
}
