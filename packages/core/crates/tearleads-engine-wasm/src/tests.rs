use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::all_tables;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_MAGIC;
use tearleads_engine::crdt::{decode_version_vector, derive_peer_id};
use tearleads_engine::sync::hex_lower;

use crate::commands_documents::derive_record_peer_id;
use crate::sql_codec::{decode_sql_value, encode_sql_value};
use crate::test_host::{NativeCallbackHost, call_cmd, call_cmd_raw};

pub(crate) fn test_blob_key_b64() -> String {
    encode_canonical_base64(&[0x42_u8; 32])
}

fn seed_workspace_docs(
    host: &NativeCallbackHost,
    blob_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let ver = call_cmd(host, "version", &json!({}))?;
    assert_eq!(ver["schemaVersion"], 27);

    let mig = call_cmd(host, "migrateSchema", &json!({}))?;
    assert_eq!(mig["tableCount"], 76);

    let _ = call_cmd(
        host,
        "upsertContainer",
        &json!({
            "id": "c-work",
            "organizationId": "org-1",
            "displayName": "Work",
            "effectiveAccessLevel": "admin",
        }),
    )?;
    let containers = call_cmd(host, "listContainers", &json!({"organizationId": "org-1"}))?;
    assert_eq!(containers["containers"].as_array().map(Vec::len), Some(1));

    let blob_sha = hex_lower(&sha256_bytes(blob_bytes));
    let blob_key_b64 = test_blob_key_b64();
    let _ = call_cmd(
        host,
        "writeBlob",
        &json!({
            "storageKey": "att-blob-1",
            "dataBase64": encode_canonical_base64(blob_bytes),
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-a",
        }),
    )?;

    let saved = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-note-1",
            "runtimePeerSeed": "device-seed-a",
            "userId": "user-1",
            "documentId": "srv-note-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "note",
            "text": "Architecture Plan\n\nZero postMessage SQLite in worker.",
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-a",
            "attachments": [{
                "slotId": "slot-1",
                "storageKey": "att-blob-1",
                "blobId": "blob-1",
                "name": "spec.bin",
                "mimeType": "application/octet-stream",
                "byteLength": blob_bytes.len(),
                "contentSha256": blob_sha,
            }],
        }),
    )?;
    assert_eq!(saved["title"], "Architecture Plan");
    assert_eq!(saved["searchIndexed"], true);

    let _ = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-env-1",
            "runtimePeerSeed": "device-seed-a",
            "userId": "user-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "env_file",
            "fields": { "fileName": "prod.env" },
            "rows": [{ "id": "r1", "fields": { "key": "STRIPE_KEY", "value": "ultra_secret_tok_999" } }],
        }),
    )?;

    let _ = call_cmd(
        host,
        "saveDocument",
        &json!({
            "localId": "doc-cal-1",
            "runtimePeerSeed": "device-seed-a",
            "userId": "user-1",
            "containerId": "c-work",
            "organizationId": "org-1",
            "documentKind": "calendar",
            "fields": { "name": "Launch Calendar" },
            "rows": [{
                "id": "ev-1",
                "fields": {
                    "title": "Rust Engine Cutover",
                    "startDate": "2026-05-10",
                    "endDate": "2026-05-10",
                    "allDay": "true",
                }
            }],
        }),
    )?;
    Ok(())
}

#[test]
fn engine_wasm_dispatcher_runs_schema_docs_search_calendar_and_backup_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let blob_bytes = b"co-located-worker-blob-payload";
    seed_workspace_docs(&host, blob_bytes)?;

    let hits = call_cmd(&host, "searchDocuments", &json!({ "query": "postMessage" }))?;
    assert_eq!(hits["localIds"], json!(["doc-note-1"]));
    let secret_hits = call_cmd(
        &host,
        "searchDocuments",
        &json!({ "query": "ultra_secret_tok_999" }),
    )?;
    assert_eq!(secret_hits["localIds"], json!([]));

    let cal = call_cmd(
        &host,
        "queryCalendar",
        &json!({ "startDate": "2026-05-01", "endDate": "2026-05-31" }),
    )?;
    assert_eq!(cal["items"][0]["title"], "Rust Engine Cutover");

    let blob_key_b64 = test_blob_key_b64();
    let exported = call_cmd(
        &host,
        "exportBackup",
        &json!({
            "password": "worker-backup-passphrase",
            "kdfIterations": 1000,
            "includeBlobs": true,
            "signingFingerprint": "1".repeat(64),
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-a",
        }),
    )?;
    assert_eq!(exported["blobCount"], 1);
    let archive_b64 = exported["archiveBase64"].as_str().unwrap_or("");

    assert!(
        call_cmd(
            &host,
            "inspectBackup",
            &json!({ "archiveBase64": archive_b64, "password": "wrong" }),
        )
        .is_err()
    );
    let inspected = call_cmd(
        &host,
        "inspectBackup",
        &json!({ "archiveBase64": archive_b64, "password": "worker-backup-passphrase" }),
    )?;
    assert_eq!(inspected["encrypted"], true);

    let fresh = NativeCallbackHost::open_memory()?;
    let fresh_key_b64 = encode_canonical_base64(&[0x77_u8; 32]);
    let _ = call_cmd(&fresh, "migrateSchema", &json!({}))?;
    let restored = call_cmd(
        &fresh,
        "restoreBackup",
        &json!({
            "archiveBase64": archive_b64,
            "password": "worker-backup-passphrase",
            "trustDomain": "https://api.tearleads.com",
            "blobKeyBase64": fresh_key_b64,
            "blobNamespace": "scope-fresh",
        }),
    )?;
    assert_eq!(restored["restoredBlobCount"], 1);
    let raw_restored = fresh
        .blobs
        .borrow()
        .get("att-blob-1")
        .cloned()
        .unwrap_or_default();
    assert!(raw_restored.starts_with(ENCRYPTED_BLOB_MAGIC));
    assert!(
        !raw_restored
            .windows(blob_bytes.len())
            .any(|w| w == blob_bytes)
    );
    assert_blob_read_and_delete_roundtrip(&fresh, &fresh_key_b64, blob_bytes)?;
    let restored_doc = call_cmd(&fresh, "readDocument", &json!({ "localId": "doc-note-1" }))?;
    assert!(
        restored_doc["text"]
            .as_str()
            .unwrap_or("")
            .contains("Zero postMessage SQLite")
    );
    let restored_search = call_cmd(
        &fresh,
        "searchDocuments",
        &json!({ "query": "postMessage" }),
    )?;
    assert_eq!(restored_search["localIds"], json!(["doc-note-1"]));
    Ok(())
}

fn assert_blob_read_and_delete_roundtrip(
    host: &NativeCallbackHost,
    key_b64: &str,
    expected: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let params = json!({
        "storageKey": "att-blob-1",
        "blobKeyBase64": key_b64,
        "blobNamespace": "scope-fresh",
    });
    let decrypted = call_cmd(host, "readBlob", &params)?;
    assert_eq!(
        decode_canonical_base64(decrypted["dataBase64"].as_str().unwrap_or("")).as_deref(),
        Some(expected)
    );
    assert_eq!(call_cmd(host, "deleteBlob", &params)?["deleted"], true);
    assert!(call_cmd(host, "readBlob", &params)?["dataBase64"].is_null());
    Ok(())
}

#[test]
fn sql_codec_roundtrips_i64_extremes_and_binary_blobs_losslessly() -> Result<(), PortError> {
    for val in [
        SqlValue::Null,
        SqlValue::Integer(i64::MIN),
        SqlValue::Integer(i64::MAX),
        SqlValue::Integer(9_007_199_254_740_993),
        SqlValue::Real(3.25),
        SqlValue::Text("café 🚀".to_owned()),
        SqlValue::Blob(vec![0, 1, 254, 255]),
    ] {
        let encoded = encode_sql_value(&val)?;
        let decoded = decode_sql_value(&encoded)?;
        assert_eq!(decoded, val);
    }
    assert!(encode_sql_value(&SqlValue::Real(f64::NAN)).is_err());
    Ok(())
}

#[test]
fn save_document_derives_sdk_compatible_peer_ids_without_mutating_peer_salt()
-> Result<(), Box<dyn std::error::Error>> {
    // Exact byte-for-byte parity with `recordPeerSeed` in `packages/client-sdk/src/data/sync/crdtPeerSeed.ts`.
    let expected_unsalted = derive_peer_id(br#"["seed-a","user-1","doc-1"]"#);
    assert_eq!(
        derive_record_peer_id("seed-a", Some("user-1"), "doc-1", None).ok(),
        Some(expected_unsalted)
    );
    let expected_salted = derive_peer_id(br#"["seed-a","user-1","doc-1","salt-9"]"#);
    assert_eq!(
        derive_record_peer_id("seed-a", Some("user-1"), "doc-1", Some("salt-9")).ok(),
        Some(expected_salted)
    );

    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;

    // Two edits from the same device+user keep 1 Loro peer and leave documents.peer_salt NULL.
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-peer-1", "runtimePeerSeed": "dev-A", "userId": "u-1", "text": "v1" }),
    )?;
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-peer-1", "runtimePeerSeed": "dev-A", "userId": "u-1", "text": "v2" }),
    )?;
    let salt_row = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT peer_salt FROM documents WHERE local_id = 'doc-peer-1'".to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(
        salt_row
            .rows
            .first()
            .and_then(|r| r.columns.get("peer_salt")),
        Some(&SqlValue::Null)
    );
    let vv_1 = call_cmd(&host, "readDocument", &json!({ "localId": "doc-peer-1" }))?;
    let peers_1 = decode_version_vector(vv_1["versionVector"].as_str())?;
    assert_eq!(peers_1.len(), 1);

    // Same localId edited by a second device (different runtimePeerSeed) gets a distinct peer.
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-peer-1", "runtimePeerSeed": "dev-B", "userId": "u-1", "text": "v3" }),
    )?;
    let vv_2 = call_cmd(&host, "readDocument", &json!({ "localId": "doc-peer-1" }))?;
    let peers_2 = decode_version_vector(vv_2["versionVector"].as_str())?;
    assert_eq!(peers_2.len(), 2);

    // Same localId and device edited by a second user (different userId) gets a 3rd distinct peer.
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({ "localId": "doc-peer-1", "runtimePeerSeed": "dev-B", "userId": "u-2", "text": "v4" }),
    )?;
    let vv_3 = call_cmd(&host, "readDocument", &json!({ "localId": "doc-peer-1" }))?;
    let peers_3 = decode_version_vector(vv_3["versionVector"].as_str())?;
    assert_eq!(peers_3.len(), 3);
    Ok(())
}

#[test]
fn tearleads_sqlite_schema_declares_no_real_or_numeric_columns() {
    for table in all_tables() {
        let upper = table.create_sql.to_ascii_uppercase();
        for forbidden in [" REAL", " FLOAT", " DOUBLE", " NUMERIC", " DECIMAL"] {
            assert!(
                !upper.contains(forbidden),
                "table {} unexpectedly declares a{forbidden} column: {}",
                table.name,
                table.create_sql
            );
        }
    }
}

#[test]
fn backup_validation_blocks_silent_plaintext_export_and_restore()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;

    let bad_org = call_cmd_raw(&host, "listContainers", &json!({ "organizationId": "" }));
    assert_eq!(bad_org["ok"], false);
    assert_eq!(bad_org["code"], "invalid_params");
    let bad_kdf = call_cmd_raw(
        &host,
        "exportBackup",
        &json!({ "password": "pw", "kdfIterations": 0 }),
    );
    assert_eq!(bad_kdf["ok"], false);
    assert_eq!(bad_kdf["code"], "invalid_params");
    for bad_export in [
        json!({}),
        json!({ "password": "" }),
        json!({ "password": 123 }),
        json!({ "password": null }),
        json!({ "password": "", "allowUnencrypted": true }),
        json!({ "password": "pw", "allowUnencrypted": true }),
        json!({ "allowUnencrypted": false }),
    ] {
        let refused_export = call_cmd_raw(&host, "exportBackup", &bad_export);
        assert_eq!(refused_export["ok"], false);
        assert_eq!(refused_export["code"], "invalid_params");
    }
    let blob_key_b64 = test_blob_key_b64();
    let explicit_plain = call_cmd(
        &host,
        "exportBackup",
        &json!({
            "allowUnencrypted": true,
            "includeBlobs": false,
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-plain",
        }),
    )?;
    let inspected_plain = call_cmd(
        &host,
        "inspectBackup",
        &json!({ "archiveBase64": explicit_plain["archiveBase64"] }),
    )?;
    assert_eq!(inspected_plain["encrypted"], false);
    let refused_plain_restore = call_cmd_raw(
        &host,
        "restoreBackup",
        &json!({
            "archiveBase64": explicit_plain["archiveBase64"],
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-plain",
        }),
    );
    assert_eq!(refused_plain_restore["ok"], false);
    assert_eq!(refused_plain_restore["code"], "invalid_params");
    let accepted_plain_restore = call_cmd(
        &host,
        "restoreBackup",
        &json!({
            "archiveBase64": explicit_plain["archiveBase64"],
            "allowUnencrypted": true,
            "trustDomain": "https://api.tearleads.com",
            "blobKeyBase64": blob_key_b64,
            "blobNamespace": "scope-plain",
        }),
    )?;
    assert!(accepted_plain_restore["tableCount"].as_u64().is_some());
    Ok(())
}

#[test]
fn save_document_refuses_remotely_purged_and_read_missing_returns_not_found()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let _ = call_cmd(&host, "migrateSchema", &json!({}))?;

    let missing = call_cmd_raw(&host, "readDocument", &json!({ "localId": "missing-id" }));
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["code"], "not_found");

    let bad_row = call_cmd_raw(
        &host,
        "saveDocument",
        &json!({
            "localId": "doc-bad-row",
            "runtimePeerSeed": "device-seed-a",
            "documentKind": "env_file",
            "rows": [{ "id": "r1", "fields": { "key": 123 } }],
        }),
    );
    assert_eq!(bad_row["ok"], false);
    assert_eq!(bad_row["code"], "invalid_params");

    // Create a note, mark it terminally remotely_purged and remove projection, then prove
    // saveDocument refuses to mutate history or resurrect projections.
    let _ = call_cmd(
        &host,
        "saveDocument",
        &json!({
            "localId": "doc-purged",
            "runtimePeerSeed": "device-seed-a",
            "documentKind": "note",
            "text": "Original secret",
        }),
    )?;
    {
        let mut db = host.db.borrow_mut();
        let _ = db.exec(&SqlQuery {
            sql: "UPDATE documents SET sync_failure_code = 'remotely_purged', \
                  sync_failure_message = 'purged by admin', \
                  sync_failure_attempted_at = '2026-04-01T00:00:00.000Z' \
                  WHERE app_kind = 'documents' AND local_id = 'doc-purged'"
                .to_owned(),
            bindings: Vec::new(),
        })?;
        let _ = db.exec(&SqlQuery {
            sql: "DELETE FROM document_projection WHERE local_id = 'doc-purged'".to_owned(),
            bindings: Vec::new(),
        })?;
    }
    let before_count = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let refused = call_cmd_raw(
        &host,
        "saveDocument",
        &json!({
            "localId": "doc-purged",
            "runtimePeerSeed": "device-seed-a",
            "text": "Attempted resurrection",
        }),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["code"], "document_remotely_purged");

    let refused_read = call_cmd_raw(&host, "readDocument", &json!({ "localId": "doc-purged" }));
    assert_eq!(refused_read["ok"], false);
    assert_eq!(refused_read["code"], "document_remotely_purged");

    let after_count = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(before_count.rows, after_count.rows);
    let proj_rows = host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT local_id FROM document_projection WHERE local_id = 'doc-purged'".to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(proj_rows.rows.len(), 0);
    Ok(())
}
