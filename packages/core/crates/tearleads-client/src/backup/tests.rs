use tearleads_proto::client::v1::{ParseBackupFileHeaderRequest, ParseBackupFileHeaderResponse};

use super::BackupError;
use super::anchors_terminal::{
    merge_document_purge_checkpoints, merge_security_incidents, retain_security_incident_rows,
    validate_security_incident_identity,
};
use super::header::{
    BACKUP_FORMAT_VERSION, build_backup_chunk_aad, derive_backup_chunk_iv,
    encode_backup_chunk_header, encode_backup_file_header, parse_backup_chunk_header,
};
use super::schema::{BackupCreateKind, validate_create_statement};
use super::table::{BackupRow, BackupSqlValue, BackupTable, is_canonical_iso_timestamp};
use crate::test_rpc::call_rpc;

#[test]
fn file_and_chunk_headers_round_trip_with_iv_and_aad() {
    let salt = vec![0x11_u8; 16];
    let base_iv = vec![0x22_u8; 12];
    let encoded = encode_backup_file_header(true, Some(600_000.0), &salt, &base_iv).unwrap();

    let parsed: ParseBackupFileHeaderResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/ParseBackupFileHeader",
        &ParseBackupFileHeaderRequest {
            bytes: encoded.to_vec(),
        },
    );
    assert_eq!(parsed.version, u32::from(BACKUP_FORMAT_VERSION));
    assert!(parsed.encrypted);
    assert_eq!(parsed.kdf_iterations, 600_000);
    assert_eq!(parsed.salt, salt);
    assert_eq!(parsed.base_iv, base_iv);

    let chunk = encode_backup_chunk_header(3.0, 2, true, 1024.0).unwrap();
    let chunk_parsed = parse_backup_chunk_header(&chunk, 3.0).unwrap();
    assert_eq!(chunk_parsed.payload_length, 1024);
    assert_eq!(chunk_parsed.chunk_type, 2);
    assert!(chunk_parsed.compressed);
    assert_eq!(chunk_parsed.chunk_index, 3);

    let iv = derive_backup_chunk_iv(&base_iv, 3.0).unwrap();
    assert_eq!(iv[..11], base_iv[..11]);
    assert_eq!(iv[11], 0x22 ^ 3);

    let aad = build_backup_chunk_aad(&encoded, &chunk).unwrap();
    assert_eq!(aad, *[encoded.as_slice(), &chunk].concat());
}

#[test]
fn ddl_validator_extracts_columns_and_rejects_injection() {
    let validate = |sql| validate_create_statement(BackupCreateKind::Table, "notes", sql, None);
    let columns = validate(
        "/* head */ CREATE TABLE IF NOT EXISTS [notes] (\"id\" TEXT PRIMARY KEY, `title` TEXT DEFAULT '; -- ok', CONSTRAINT c UNIQUE (id)) STRICT; -- tail",
    );
    assert_eq!(columns.unwrap(), ["id", "title"]);

    let err = validate("CREATE TABLE notes (id TEXT); DELETE FROM trusted_user_identity_pins");
    assert!(err.unwrap_err().to_string().contains("Backup schema"));
}

#[test]
fn purge_checkpoint_conflict_returns_structured_evidence() {
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let row = |manifest: &str| BackupRow {
        fields: vec![
            (
                "document_id".to_owned(),
                BackupSqlValue::String("doc-1".to_owned()),
            ),
            (
                "organization_id".to_owned(),
                BackupSqlValue::String("org-1".to_owned()),
            ),
            (
                "document_manifest_hash".to_owned(),
                BackupSqlValue::String(manifest.to_owned()),
            ),
            (
                "purge_event_hash".to_owned(),
                BackupSqlValue::String(hash_a.clone()),
            ),
            (
                "updated_at".to_owned(),
                BackupSqlValue::String("2026-09-12T12:00:00.000Z".to_owned()),
            ),
        ],
    };
    let table = |manifest: &str| BackupTable {
        name: "document_purge_checkpoints".to_owned(),
        sql: "CREATE TABLE document_purge_checkpoints (id TEXT)".to_owned(),
        columns: vec![
            "document_id".to_owned(),
            "organization_id".to_owned(),
            "document_manifest_hash".to_owned(),
            "purge_event_hash".to_owned(),
            "updated_at".to_owned(),
        ],
        rows: vec![row(manifest)],
    };
    let err =
        merge_document_purge_checkpoints(Some(&table(&hash_a)), Some(&table(&hash_b))).unwrap_err();
    match err {
        BackupError::PurgeConflict(conflict) => {
            assert_eq!(conflict.document_id, "doc-1");
            assert_eq!(conflict.current_document_manifest_hash, hash_a);
            assert_eq!(conflict.restored_document_manifest_hash, hash_b);
        }
        other @ BackupError::Invalid(_) => panic!("expected PurgeConflict, got {other:?}"),
    }
}

/// The id names each of these columns, so a row that says something else is forged.
fn assert_forged_incidents_are_refused(row: &BackupRow) {
    for (column, forgery) in [
        ("id", "forged"),
        ("trust_domain", "forged"),
        ("code", "forged"),
        ("operation", "forged"),
        ("object_kind", "forged"),
        ("object_id", "forged"),
        ("organization_id", "forged"),
        ("evidence_hashes", "{}"),
    ] {
        let mut forged = row.clone();
        for (name, value) in &mut forged.fields {
            if name == column {
                *value = BackupSqlValue::String(forgery.to_owned());
            }
        }
        assert_ne!(&forged, row, "{column}");
        let error = validate_security_incident_identity(&forged).unwrap_err();
        assert!(
            error.to_string().contains("id does not match its evidence"),
            "{column}: {error}"
        );
    }
}

#[test]
fn security_incident_identity_and_retention_enforce_invariants() {
    assert!(is_canonical_iso_timestamp("1970-01-01T00:00:00.000Z"));
    assert!(!is_canonical_iso_timestamp("1970-01-01T00:00:00Z"));

    let evidence = format!(
        "{{\"__proto__\":\"{}\",\"manifestHash\":\"{}\"}}",
        "p".repeat(64),
        "m".repeat(64)
    );
    let identity_json = format!(
        "[\"trust\",\"rollback\",\"document.sync\",\"document\",\"obj-1\",\"org-1\",{}]",
        tearleads_core::canonical::CanonicalJson::from(evidence.as_str()).to_canonical_string()
    );
    let digest = tearleads_core::hash::sha256_bytes(identity_json.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    let id = format!("incident_v1_{hex}");
    let row = BackupRow {
        fields: vec![
            ("id".to_owned(), BackupSqlValue::String(id.clone())),
            (
                "trust_domain".to_owned(),
                BackupSqlValue::String("trust".to_owned()),
            ),
            (
                "code".to_owned(),
                BackupSqlValue::String("rollback".to_owned()),
            ),
            (
                "operation".to_owned(),
                BackupSqlValue::String("document.sync".to_owned()),
            ),
            (
                "object_kind".to_owned(),
                BackupSqlValue::String("document".to_owned()),
            ),
            (
                "object_id".to_owned(),
                BackupSqlValue::String("obj-1".to_owned()),
            ),
            (
                "organization_id".to_owned(),
                BackupSqlValue::String("org-1".to_owned()),
            ),
            (
                "evidence_hashes".to_owned(),
                BackupSqlValue::String(evidence),
            ),
            (
                "detected_at".to_owned(),
                BackupSqlValue::String("2026-01-01T00:00:00.000Z".to_owned()),
            ),
            (
                "last_detected_at".to_owned(),
                BackupSqlValue::String("2026-01-02T00:00:00.000Z".to_owned()),
            ),
            ("occurrence_count".to_owned(), BackupSqlValue::Number(2.0)),
        ],
    };
    validate_security_incident_identity(&row).unwrap();
    assert_forged_incidents_are_refused(&row);
    let retained = retain_security_incident_rows(
        std::slice::from_ref(&row),
        &tearleads_core::canonical::StringSet::from_iter([id]),
    )
    .unwrap();
    assert_eq!(retained.len(), 1);

    let table = BackupTable {
        name: "security_incidents".to_owned(),
        sql: String::new(),
        columns: row.fields.iter().map(|(c, _)| c.clone()).collect(),
        rows: vec![row],
    };
    let merged = merge_security_incidents(Some(&table), Some(&table), 1_770_000_000_000.0).unwrap();
    assert_eq!(merged.unwrap().rows.len(), 1);
}
