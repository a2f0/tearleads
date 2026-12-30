use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_MAGIC;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, DocumentAttachmentInput, ReadBlobRequest, SaveDocumentRequest,
    UpsertContainerRequest, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::tests_proto_dispatch::ProtoHarness;

const WRITE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/WriteBlob";
const READ_BLOB: &str = "tearleads.engine.v1.EngineBlobService/ReadBlob";
const SAVE_DOC: &str = "tearleads.engine.v1.EngineDocumentService/SaveDocument";
const UPSERT_CTR: &str = "tearleads.engine.v1.EngineContainerService/UpsertContainer";

fn enc(key: Vec<u8>, ns: &str) -> BlobEncryptionOverride {
    BlobEncryptionOverride {
        blob_key: key,
        blob_namespace: ns.to_owned(),
    }
}

#[test]
fn encrypted_blobs_reject_wrong_key_wrong_namespace_and_tampering()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let key_a = vec![0x42_u8; 32];
    let key_b = vec![0x99_u8; 32];
    let secret = b"TOP_SECRET_ATTACHMENT_BYTES_NEVER_PLAINTEXT";

    // Missing or wrong-length blob keys are refused before touching the host store.
    let no_key_msg = h.expect_err_message(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "k-no-key".to_owned(),
            data: secret.to_vec(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(no_key_msg.contains("invalid_params"), "{no_key_msg}");
    let short_key_msg = h.expect_err_message(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "k-short-key".to_owned(),
            data: secret.to_vec(),
            encryption: Some(enc(vec![1_u8; 16], "ns-a")),
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(short_key_msg.contains("invalid_params"), "{short_key_msg}");
    assert!(h.host.blobs.borrow().is_empty());

    let _: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "k-secret".to_owned(),
            data: secret.to_vec(),
            encryption: Some(enc(key_a.clone(), "ns-a")),
        },
    )?;
    let raw = h
        .host
        .blobs
        .borrow()
        .get("k-secret")
        .cloned()
        .unwrap_or_default();
    assert!(raw.starts_with(ENCRYPTED_BLOB_MAGIC));
    assert!(!raw.windows(secret.len()).any(|w| w == secret));

    // Wrong key and wrong namespace (AAD mismatch) both fail authentication.
    for (wrong_key, wrong_ns) in [(&key_b, "ns-a"), (&key_a, "ns-other")] {
        let msg = h.expect_err_message(
            READ_BLOB,
            &ReadBlobRequest {
                storage_key: "k-secret".to_owned(),
                encryption: Some(enc(wrong_key.clone(), wrong_ns)),
            },
            ErrorCode::Internal,
        )?;
        assert!(msg.contains("blob_error"), "{msg}");
    }

    // Tampering one ciphertext byte causes ReadBlob to fail authentication.
    if let Some(buf) = h.host.blobs.borrow_mut().get_mut("k-secret")
        && let Some(last) = buf.last_mut()
    {
        *last ^= 0xff;
    }
    let tampered_msg = h.expect_err_message(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "k-secret".to_owned(),
            encryption: Some(enc(key_a, "ns-a")),
        },
        ErrorCode::Internal,
    )?;
    assert!(tampered_msg.contains("blob_error"), "{tampered_msg}");
    Ok(())
}

#[test]
fn save_document_verifies_linked_attachments() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let encryption = enc(vec![0x42_u8; 32], "ns-verify");
    let payload = b"verified-attachment-payload";
    let digest = hex_lower(&sha256_bytes(payload));

    let _: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "att-1".to_owned(),
            data: payload.to_vec(),
            encryption: Some(encryption.clone()),
        },
    )?;

    // Mismatched byteLength, mismatched contentSha256, and missing blob are all refused.
    for (label, att, expected_code, expected_tag) in [
        (
            "wrong length",
            DocumentAttachmentInput {
                slot_id: "s1".to_owned(),
                storage_key: Some("att-1".to_owned()),
                blob_id: None,
                name: "a.bin".to_owned(),
                mime_type: None,
                byte_length: u64::try_from(payload.len() + 1)?,
                content_sha256: digest.clone(),
            },
            ErrorCode::InvalidArgument,
            "integrity_error",
        ),
        (
            "wrong sha",
            DocumentAttachmentInput {
                slot_id: "s1".to_owned(),
                storage_key: Some("att-1".to_owned()),
                blob_id: None,
                name: "a.bin".to_owned(),
                mime_type: None,
                byte_length: u64::try_from(payload.len())?,
                content_sha256: "0".repeat(64),
            },
            ErrorCode::InvalidArgument,
            "integrity_error",
        ),
        (
            "missing blob",
            DocumentAttachmentInput {
                slot_id: "s1".to_owned(),
                storage_key: Some("att-missing".to_owned()),
                blob_id: None,
                name: "a.bin".to_owned(),
                mime_type: None,
                byte_length: u64::try_from(payload.len())?,
                content_sha256: digest,
            },
            ErrorCode::NotFound,
            "not_found",
        ),
    ] {
        let mut req = SaveDocumentRequest::default();
        req.local_id = "doc-bad-att".to_owned();
        req.runtime_peer_seed = "seed-a".to_owned();
        req.encryption = Some(encryption.clone());
        req.attachments = vec![att];
        let msg = h.expect_err_message(SAVE_DOC, &req, expected_code)?;
        assert!(msg.contains(expected_tag), "case {label}: {msg}");
    }
    Ok(())
}

#[test]
fn optional_fields_reject_empty_values() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    // Empty optional strings must be rejected instead of silently treated as absent.
    let mut bad_ctr = SaveDocumentRequest::default();
    bad_ctr.local_id = "doc-bad-opt".to_owned();
    bad_ctr.runtime_peer_seed = "seed-a".to_owned();
    bad_ctr.container_id = Some(String::new());
    h.expect_err(SAVE_DOC, &bad_ctr, ErrorCode::InvalidArgument)?;
    let mut bad_org = SaveDocumentRequest::default();
    bad_org.local_id = "doc-bad-org".to_owned();
    bad_org.runtime_peer_seed = "seed-a".to_owned();
    bad_org.organization_id = Some(String::new());
    h.expect_err(SAVE_DOC, &bad_org, ErrorCode::InvalidArgument)?;
    h.expect_err(
        UPSERT_CTR,
        &UpsertContainerRequest {
            id: "c-bad-opt".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some(String::new()),
            ..UpsertContainerRequest::default()
        },
        ErrorCode::InvalidArgument,
    )?;
    h.expect_err(
        UPSERT_CTR,
        &UpsertContainerRequest {
            id: "c-bad-name".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some(String::new()),
            ..UpsertContainerRequest::default()
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}
