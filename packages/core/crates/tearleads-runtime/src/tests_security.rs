use serde_json::json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_MAGIC;
use tearleads_engine::sync::hex_lower;

use crate::test_host::{NativeCallbackHost, call_cmd, call_cmd_raw};
use crate::tests::test_blob_key_b64;

#[test]
fn encrypted_blobs_reject_wrong_key_wrong_namespace_and_tampering()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;
    let key_a = test_blob_key_b64();
    let key_b = encode_canonical_base64(&[0x99_u8; 32]);
    let secret = b"TOP_SECRET_ATTACHMENT_BYTES_NEVER_PLAINTEXT";

    // Missing or wrong-length blob keys are refused before touching the host store.
    assert_eq!(
        call_cmd_raw(
            &host,
            "writeBlob",
            &json!({
                "storageKey": "k-no-key",
                "dataBase64": encode_canonical_base64(secret),
            }),
        )["code"],
        "invalid_params"
    );
    assert_eq!(
        call_cmd_raw(
            &host,
            "writeBlob",
            &json!({
                "storageKey": "k-short-key",
                "dataBase64": encode_canonical_base64(secret),
                "blobKeyBase64": encode_canonical_base64(&[1_u8; 16]),
                "blobNamespace": "ns-a",
            }),
        )["code"],
        "invalid_params"
    );
    assert!(host.blobs.borrow().is_empty());

    let _ = call_cmd(
        &host,
        "writeBlob",
        &json!({
            "storageKey": "k-secret",
            "dataBase64": encode_canonical_base64(secret),
            "blobKeyBase64": key_a,
            "blobNamespace": "ns-a",
        }),
    )?;
    let raw = host
        .blobs
        .borrow()
        .get("k-secret")
        .cloned()
        .unwrap_or_default();
    assert!(raw.starts_with(ENCRYPTED_BLOB_MAGIC));
    assert!(!raw.windows(secret.len()).any(|w| w == secret));

    // Wrong key and wrong namespace (AAD mismatch) both fail authentication.
    assert_eq!(
        call_cmd_raw(
            &host,
            "readBlob",
            &json!({
                "storageKey": "k-secret",
                "blobKeyBase64": key_b,
                "blobNamespace": "ns-a",
            }),
        )["code"],
        "blob_error"
    );
    assert_eq!(
        call_cmd_raw(
            &host,
            "readBlob",
            &json!({
                "storageKey": "k-secret",
                "blobKeyBase64": key_a,
                "blobNamespace": "ns-other",
            }),
        )["code"],
        "blob_error"
    );

    // Tampering one ciphertext byte causes readBlob to fail authentication.
    if let Some(buf) = host.blobs.borrow_mut().get_mut("k-secret")
        && let Some(last) = buf.last_mut()
    {
        *last ^= 0xff;
    }
    assert_eq!(
        call_cmd_raw(
            &host,
            "readBlob",
            &json!({
                "storageKey": "k-secret",
                "blobKeyBase64": key_a,
                "blobNamespace": "ns-a",
            }),
        )["code"],
        "blob_error"
    );
    Ok(())
}

#[test]
fn save_document_verifies_linked_attachments() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;
    let key = test_blob_key_b64();
    let payload = b"verified-attachment-payload";
    let digest = hex_lower(&sha256_bytes(payload));

    let _ = call_cmd(
        &host,
        "writeBlob",
        &json!({
            "storageKey": "att-1",
            "dataBase64": encode_canonical_base64(payload),
            "blobKeyBase64": key,
            "blobNamespace": "ns-verify",
        }),
    )?;

    // Mismatched byteLength, mismatched contentSha256, and missing blob are all refused.
    for (label, att, expected_code) in [
        (
            "wrong length",
            json!({
                "slotId": "s1",
                "storageKey": "att-1",
                "name": "a.bin",
                "byteLength": payload.len() + 1,
                "contentSha256": digest,
            }),
            "integrity_error",
        ),
        (
            "wrong sha",
            json!({
                "slotId": "s1",
                "storageKey": "att-1",
                "name": "a.bin",
                "byteLength": payload.len(),
                "contentSha256": "0".repeat(64),
            }),
            "integrity_error",
        ),
        (
            "missing blob",
            json!({
                "slotId": "s1",
                "storageKey": "att-missing",
                "name": "a.bin",
                "byteLength": payload.len(),
                "contentSha256": digest,
            }),
            "not_found",
        ),
    ] {
        let res = call_cmd_raw(
            &host,
            "saveDocument",
            &json!({
                "localId": "doc-bad-att",
                "runtimePeerSeed": "seed-a",
                "blobKeyBase64": key,
                "blobNamespace": "ns-verify",
                "attachments": [att],
            }),
        );
        assert_eq!(res["ok"], false, "case {label} should fail");
        assert_eq!(res["code"], expected_code, "case {label}");
    }
    Ok(())
}

#[test]
fn optional_fields_reject_non_string_values() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;
    // Non-string optional fields must be rejected instead of silently dropped.
    assert_eq!(
        call_cmd_raw(
            &host,
            "saveDocument",
            &json!({
                "localId": "doc-bad-opt",
                "runtimePeerSeed": "seed-a",
                "containerId": 5,
            }),
        )["code"],
        "invalid_params"
    );
    assert_eq!(
        call_cmd_raw(
            &host,
            "upsertContainer",
            &json!({
                "id": "c-bad-opt",
                "organizationId": "org-1",
                "parentId": 42,
            }),
        )["code"],
        "invalid_params"
    );
    assert_eq!(
        call_cmd_raw(
            &host,
            "upsertContainer",
            &json!({
                "id": "c-bad-bool",
                "organizationId": "org-1",
                "rootLaneMember": "yes",
            }),
        )["code"],
        "invalid_params"
    );
    assert_eq!(
        call_cmd_raw(
            &host,
            "saveDocument",
            &json!({
                "localId": "doc-bad-field",
                "runtimePeerSeed": "seed-a",
                "fields": { "count": 42 },
            }),
        )["code"],
        "invalid_params"
    );
    Ok(())
}
