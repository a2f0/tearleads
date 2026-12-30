use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, all_tables};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_MAGIC;
use tearleads_engine::crdt::{decode_version_vector, derive_peer_id};
use tearleads_engine::sync::{derive_record_peer_id, hex_lower};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, DeleteBlobRequest, DeleteBlobResponse, DocumentRowInput,
    ExportBackupRequest, ExportBackupResponse, GetVersionRequest, GetVersionResponse,
    InspectBackupRequest, InspectBackupResponse, ListContainersRequest, ListContainersResponse,
    MigrateSchemaRequest, MigrateSchemaResponse, NullableStringValue, QueryCalendarRequest,
    QueryCalendarResponse, ReadBlobRequest, ReadBlobResponse, ReadDocumentRequest,
    ReadDocumentResponse, RestoreBackupRequest, RestoreBackupResponse, SaveDocumentRequest,
    SaveDocumentResponse, SearchDocumentsRequest, SearchDocumentsResponse, UpsertContainerRequest,
    UpsertContainerResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::test_host::{attachment_input_proto, save_doc_proto_req};
use crate::tests_proto_dispatch::ProtoHarness;

const GET_VERSION: &str = "tearleads.engine.v1.EngineSystemService/GetVersion";
const MIGRATE_SCHEMA: &str = "tearleads.engine.v1.EngineSystemService/MigrateSchema";
const UPSERT_CTR: &str = "tearleads.engine.v1.EngineContainerService/UpsertContainer";
const LIST_CTRS: &str = "tearleads.engine.v1.EngineContainerService/ListContainers";
const WRITE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/WriteBlob";
const READ_BLOB: &str = "tearleads.engine.v1.EngineBlobService/ReadBlob";
const DELETE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/DeleteBlob";
const SAVE_DOC: &str = "tearleads.engine.v1.EngineDocumentService/SaveDocument";
const READ_DOC: &str = "tearleads.engine.v1.EngineDocumentService/ReadDocument";
const SEARCH_DOCS: &str = "tearleads.engine.v1.EngineQueryService/SearchDocuments";
const QUERY_CAL: &str = "tearleads.engine.v1.EngineQueryService/QueryCalendar";
const EXPORT_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/ExportBackup";
const INSPECT_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/InspectBackup";
const RESTORE_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/RestoreBackup";

pub(crate) fn test_blob_key_b64() -> String {
    encode_canonical_base64(&[0x42_u8; 32])
}

fn test_blob_enc(key_byte: u8, ns: &str) -> BlobEncryptionOverride {
    BlobEncryptionOverride {
        blob_key: vec![key_byte; 32],
        blob_namespace: ns.to_owned(),
    }
}

fn str_fields(pairs: &[(&str, &str)]) -> HashMap<String, NullableStringValue> {
    pairs
        .iter()
        .map(|(k, v)| {
            (
                (*k).to_owned(),
                NullableStringValue {
                    value: Some((*v).to_owned()),
                },
            )
        })
        .collect()
}

fn row_input(id: &str, pairs: &[(&str, &str)]) -> DocumentRowInput {
    DocumentRowInput {
        id: id.to_owned(),
        fields: pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
    }
}

fn search_req(query: &str) -> SearchDocumentsRequest {
    let mut req = SearchDocumentsRequest::default();
    req.query = query.to_owned();
    req
}

fn seed_workspace_docs(
    h: &mut ProtoHarness,
    blob_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let ver: GetVersionResponse = h.call(GET_VERSION, &GetVersionRequest {})?;
    assert_eq!(ver.schema_version, LOCAL_SCHEMA_LATEST_VERSION);

    let mig: MigrateSchemaResponse = h.call(MIGRATE_SCHEMA, &MigrateSchemaRequest {})?;
    assert_eq!(usize::try_from(mig.table_count)?, all_tables().len());

    let _: UpsertContainerResponse = h.call(
        UPSERT_CTR,
        &UpsertContainerRequest {
            id: "c-work".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Work".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let containers: ListContainersResponse = h.call(
        LIST_CTRS,
        &ListContainersRequest {
            organization_id: Some("org-1".to_owned()),
        },
    )?;
    assert_eq!(containers.containers.len(), 1);

    let blob_sha = hex_lower(&sha256_bytes(blob_bytes));
    let enc = test_blob_enc(0x42, "scope-a");
    let _: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "att-blob-1".to_owned(),
            data: blob_bytes.to_vec(),
            encryption: Some(enc.clone()),
        },
    )?;

    let mut note_req = save_doc_proto_req(
        "doc-note-1",
        "device-seed-a",
        Some("c-work"),
        Some("org-1"),
        Some("note"),
        Some("Architecture Plan\n\nZero postMessage SQLite in worker."),
    );
    note_req.user_id = Some("user-1".to_owned());
    note_req.document_id = Some("srv-note-1".to_owned());
    note_req.encryption = Some(enc);
    note_req.attachments = vec![attachment_input_proto(
        "slot-1",
        Some("att-blob-1"),
        Some("blob-1"),
        "spec.bin",
        Some("application/octet-stream"),
        u64::try_from(blob_bytes.len())?,
        &blob_sha,
    )];
    let saved: SaveDocumentResponse = h.call(SAVE_DOC, &note_req)?;
    assert_eq!(saved.title, "Architecture Plan");
    assert!(saved.search_indexed);

    let mut env_req = save_doc_proto_req(
        "doc-env-1",
        "device-seed-a",
        Some("c-work"),
        Some("org-1"),
        Some("env_file"),
        None,
    );
    env_req.user_id = Some("user-1".to_owned());
    env_req.fields = str_fields(&[("fileName", "prod.env")]);
    env_req.rows = vec![row_input(
        "r1",
        &[("key", "STRIPE_KEY"), ("value", "ultra_secret_tok_999")],
    )];
    let _: SaveDocumentResponse = h.call(SAVE_DOC, &env_req)?;

    let mut cal_req = save_doc_proto_req(
        "doc-cal-1",
        "device-seed-a",
        Some("c-work"),
        Some("org-1"),
        Some("calendar"),
        None,
    );
    cal_req.user_id = Some("user-1".to_owned());
    cal_req.fields = str_fields(&[("name", "Launch Calendar")]);
    cal_req.rows = vec![row_input(
        "ev-1",
        &[
            ("title", "Rust Engine Cutover"),
            ("startDate", "2026-05-10"),
            ("endDate", "2026-05-10"),
            ("allDay", "true"),
        ],
    )];
    let _: SaveDocumentResponse = h.call(SAVE_DOC, &cal_req)?;
    Ok(())
}

#[test]
fn engine_wasm_dispatcher_runs_schema_docs_search_calendar_and_backup_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open()?;
    let blob_bytes = b"co-located-worker-blob-payload";
    seed_workspace_docs(&mut h, blob_bytes)?;

    let hits: SearchDocumentsResponse = h.call(SEARCH_DOCS, &search_req("postMessage"))?;
    assert_eq!(hits.local_ids, vec!["doc-note-1"]);
    let secret_hits: SearchDocumentsResponse =
        h.call(SEARCH_DOCS, &search_req("ultra_secret_tok_999"))?;
    assert_eq!(secret_hits.local_ids, Vec::<String>::new());

    let cal: QueryCalendarResponse = h.call(
        QUERY_CAL,
        &QueryCalendarRequest {
            start_date: "2026-05-01".to_owned(),
            end_date: "2026-05-31".to_owned(),
            ..QueryCalendarRequest::default()
        },
    )?;
    assert_eq!(cal.items[0].title, "Rust Engine Cutover");

    let mut export_req = ExportBackupRequest::default();
    export_req.password = Some("worker-backup-passphrase".to_owned());
    export_req.kdf_iterations = Some(1000);
    export_req.include_blobs = Some(true);
    export_req.signing_fingerprint = Some("1".repeat(64));
    export_req.encryption = Some(test_blob_enc(0x42, "scope-a"));
    let exported: ExportBackupResponse = h.call(EXPORT_BACKUP, &export_req)?;
    assert_eq!(exported.blob_count, 1);

    h.expect_err(
        INSPECT_BACKUP,
        &InspectBackupRequest {
            archive: exported.archive.clone(),
            password: Some("wrong".to_owned()),
        },
        ErrorCode::Internal,
    )?;
    let inspected: InspectBackupResponse = h.call(
        INSPECT_BACKUP,
        &InspectBackupRequest {
            archive: exported.archive.clone(),
            password: Some("worker-backup-passphrase".to_owned()),
        },
    )?;
    assert!(inspected.encrypted);

    let mut fresh = ProtoHarness::open_migrated()?;
    let fresh_enc = test_blob_enc(0x77, "scope-fresh");
    let mut restore_req = RestoreBackupRequest::default();
    restore_req.archive = exported.archive.clone();
    restore_req.password = Some("worker-backup-passphrase".to_owned());
    restore_req.trust_domain = Some("https://api.tearleads.com".to_owned());
    restore_req.encryption = Some(fresh_enc.clone());
    let restored: RestoreBackupResponse = fresh.call(RESTORE_BACKUP, &restore_req)?;
    assert_eq!(restored.restored_blob_count, 1);
    let raw_restored = fresh
        .host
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

    assert_blob_read_and_delete_roundtrip(&mut fresh, &fresh_enc, blob_bytes)?;
    let restored_doc: ReadDocumentResponse = fresh.call(
        READ_DOC,
        &ReadDocumentRequest {
            local_id: "doc-note-1".to_owned(),
        },
    )?;
    assert!(restored_doc.text.contains("Zero postMessage SQLite"));
    let restored_search: SearchDocumentsResponse =
        fresh.call(SEARCH_DOCS, &search_req("postMessage"))?;
    assert_eq!(restored_search.local_ids, vec!["doc-note-1"]);
    Ok(())
}

fn assert_blob_read_and_delete_roundtrip(
    h: &mut ProtoHarness,
    encryption: &BlobEncryptionOverride,
    expected: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let read_req = ReadBlobRequest {
        storage_key: "att-blob-1".to_owned(),
        encryption: Some(encryption.clone()),
    };
    let decrypted: ReadBlobResponse = h.call(READ_BLOB, &read_req)?;
    assert_eq!(decrypted.data.as_deref(), Some(expected));
    let deleted: DeleteBlobResponse = h.call(
        DELETE_BLOB,
        &DeleteBlobRequest {
            storage_key: "att-blob-1".to_owned(),
            encryption: Some(encryption.clone()),
        },
    )?;
    assert!(deleted.deleted);
    let missing: ReadBlobResponse = h.call(READ_BLOB, &read_req)?;
    assert!(missing.data.is_none());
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

    let mut h = ProtoHarness::open_migrated()?;

    // Two edits from the same device+user keep 1 Loro peer and the salt of the new row.
    let mut salts = Vec::new();
    for text in ["v1", "v2"] {
        let mut req = save_doc_proto_req("doc-peer-1", "dev-A", None, None, None, Some(text));
        req.user_id = Some("u-1".to_owned());
        let _: SaveDocumentResponse = h.call(SAVE_DOC, &req)?;
        let row = h.host.db.borrow_mut().exec(&SqlQuery {
            sql: "SELECT peer_salt FROM documents WHERE local_id = 'doc-peer-1'".to_owned(),
            bindings: Vec::new(),
        })?;
        salts.push(row.rows[0].columns.get("peer_salt").cloned());
    }
    assert!(matches!(&salts[0], Some(SqlValue::Text(salt)) if !salt.is_empty()));
    assert_eq!(salts[0], salts[1]);
    let read_req = ReadDocumentRequest {
        local_id: "doc-peer-1".to_owned(),
    };
    let vv_1: ReadDocumentResponse = h.call(READ_DOC, &read_req)?;
    assert_eq!(decode_version_vector(Some(&vv_1.version_vector))?.len(), 1);

    // Same localId edited by a second device (different runtimePeerSeed) and a
    // second user (different userId) each get a distinct peer.
    for (seed, user, text, expected_peers) in [("dev-B", "u-1", "v3", 2), ("dev-B", "u-2", "v4", 3)]
    {
        let mut req = save_doc_proto_req("doc-peer-1", seed, None, None, None, Some(text));
        req.user_id = Some(user.to_owned());
        let _: SaveDocumentResponse = h.call(SAVE_DOC, &req)?;
        let vv: ReadDocumentResponse = h.call(READ_DOC, &read_req)?;
        assert_eq!(
            decode_version_vector(Some(&vv.version_vector))?.len(),
            expected_peers
        );
    }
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
    let mut h = ProtoHarness::open_migrated()?;

    h.expect_err(
        LIST_CTRS,
        &ListContainersRequest {
            organization_id: Some(String::new()),
        },
        ErrorCode::InvalidArgument,
    )?;
    let enc = test_blob_enc(0x42, "scope-plain");
    let mut bad_kdf = ExportBackupRequest::default();
    bad_kdf.password = Some("pw".to_owned());
    bad_kdf.kdf_iterations = Some(0);
    bad_kdf.encryption = Some(enc.clone());
    h.expect_err(EXPORT_BACKUP, &bad_kdf, ErrorCode::InvalidArgument)?;

    for (password, allow_unencrypted) in [
        (None, false),
        (Some(""), false),
        (Some(""), true),
        (Some("pw"), true),
    ] {
        let mut req = ExportBackupRequest::default();
        req.password = password.map(str::to_owned);
        req.allow_unencrypted = allow_unencrypted;
        req.encryption = Some(enc.clone());
        h.expect_err(EXPORT_BACKUP, &req, ErrorCode::InvalidArgument)?;
    }
    let mut plain_export_req = ExportBackupRequest::default();
    plain_export_req.allow_unencrypted = true;
    plain_export_req.include_blobs = Some(false);
    plain_export_req.encryption = Some(enc.clone());
    let explicit_plain: ExportBackupResponse = h.call(EXPORT_BACKUP, &plain_export_req)?;
    let inspected_plain: InspectBackupResponse = h.call(
        INSPECT_BACKUP,
        &InspectBackupRequest {
            archive: explicit_plain.archive.clone(),
            password: None,
        },
    )?;
    assert!(!inspected_plain.encrypted);
    let mut refused_restore = RestoreBackupRequest::default();
    refused_restore.archive = explicit_plain.archive.clone();
    refused_restore.encryption = Some(enc.clone());
    h.expect_err(RESTORE_BACKUP, &refused_restore, ErrorCode::InvalidArgument)?;
    let mut accepted_restore = RestoreBackupRequest::default();
    accepted_restore.archive = explicit_plain.archive.clone();
    accepted_restore.allow_unencrypted = true;
    accepted_restore.trust_domain = Some("https://api.tearleads.com".to_owned());
    accepted_restore.encryption = Some(enc);
    let accepted_plain: RestoreBackupResponse = h.call(RESTORE_BACKUP, &accepted_restore)?;
    assert!(accepted_plain.table_count >= 1);
    Ok(())
}

#[test]
fn save_document_refuses_remotely_purged_and_read_missing_returns_not_found()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;

    h.expect_err(
        READ_DOC,
        &ReadDocumentRequest {
            local_id: "missing-id".to_owned(),
        },
        ErrorCode::NotFound,
    )?;

    // Create a note, mark it terminally remotely_purged and remove projection, then prove
    // SaveDocument refuses to mutate history or resurrect projections.
    let mut purged_req = SaveDocumentRequest::default();
    purged_req.local_id = "doc-purged".to_owned();
    purged_req.runtime_peer_seed = "device-seed-a".to_owned();
    purged_req.document_kind = Some("note".to_owned());
    purged_req.text = Some("Original secret".to_owned());
    let _: SaveDocumentResponse = h.call(SAVE_DOC, &purged_req)?;
    {
        let mut db = h.host.db.borrow_mut();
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
    let before_count = h.host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let mut resurrect_req = SaveDocumentRequest::default();
    resurrect_req.local_id = "doc-purged".to_owned();
    resurrect_req.runtime_peer_seed = "device-seed-a".to_owned();
    resurrect_req.text = Some("Attempted resurrection".to_owned());
    let refused_save =
        h.expect_err_message(SAVE_DOC, &resurrect_req, ErrorCode::InvalidArgument)?;
    assert!(
        refused_save.contains("document_remotely_purged"),
        "{refused_save}"
    );

    let refused_read = h.expect_err_message(
        READ_DOC,
        &ReadDocumentRequest {
            local_id: "doc-purged".to_owned(),
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        refused_read.contains("document_remotely_purged"),
        "{refused_read}"
    );

    let after_count = h.host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = 'doc-purged'"
            .to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(before_count.rows, after_count.rows);
    let proj_rows = h.host.db.borrow_mut().exec(&SqlQuery {
        sql: "SELECT local_id FROM document_projection WHERE local_id = 'doc-purged'".to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(proj_rows.rows.len(), 0);
    Ok(())
}
