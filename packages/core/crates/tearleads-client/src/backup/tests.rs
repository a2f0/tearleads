use tearleads_proto::Message as _;
use tearleads_proto::client::v1::{
    BackupCreateKind as ProtoCreateKind, BackupSqlFieldMessage, BackupSqlRowMessage,
    BackupSqlValueMessage, BackupTableMessage, BuildBackupChunkAadRequest,
    BuildBackupChunkAadResponse, DeriveBackupChunkIvRequest, DeriveBackupChunkIvResponse,
    EncodeBackupChunkHeaderRequest, EncodeBackupChunkHeaderResponse, EncodeBackupFileHeaderRequest,
    EncodeBackupFileHeaderResponse, MergeSecurityAnchorTableRequest,
    MergeSecurityAnchorTableResponse, ParseBackupChunkHeaderRequest,
    ParseBackupChunkHeaderResponse, ParseBackupFileHeaderRequest, ParseBackupFileHeaderResponse,
    SecurityAnchorKind, ValidateBackupCreateStatementRequest,
    ValidateBackupCreateStatementResponse, backup_sql_value_message,
};
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

use super::BackupError;
use super::anchors_terminal::{
    merge_document_purge_checkpoints, merge_security_incidents, retain_security_incident_rows,
    validate_security_incident_identity,
};
use super::header::{BACKUP_FORMAT_VERSION, BACKUP_HEADER_SIZE};
use super::table::{BackupRow, BackupSqlValue, BackupTable, is_canonical_iso_timestamp};
use crate::dispatch_bytes;

fn call_rpc<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    method: &str,
    request: &Req,
) -> Resp {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
        other => panic!("expected payload response, got {other:?}"),
    }
}

fn call_rpc_err<Req: tearleads_proto::Message>(method: &str, request: &Req) -> (i32, String) {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Error(err)) => (err.code, err.message.clone()),
        other => panic!("expected error response, got {other:?}"),
    }
}

#[test]
fn file_and_chunk_headers_round_trip_with_iv_and_aad() {
    let salt = vec![0x11_u8; 16];
    let base_iv = vec![0x22_u8; 12];
    let encoded: EncodeBackupFileHeaderResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/EncodeBackupFileHeader",
        &EncodeBackupFileHeaderRequest {
            encrypted: true,
            has_kdf_iterations: true,
            kdf_iterations: 600_000.0,
            salt: salt.clone(),
            base_iv: base_iv.clone(),
        },
    );
    assert_eq!(encoded.header_bytes.len(), BACKUP_HEADER_SIZE);

    let parsed: ParseBackupFileHeaderResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/ParseBackupFileHeader",
        &ParseBackupFileHeaderRequest {
            bytes: encoded.header_bytes.clone(),
        },
    );
    assert_eq!(parsed.version, u32::from(BACKUP_FORMAT_VERSION));
    assert!(parsed.encrypted);
    assert_eq!(parsed.kdf_iterations, 600_000);
    assert_eq!(parsed.salt, salt);
    assert_eq!(parsed.base_iv, base_iv);

    let chunk_encoded: EncodeBackupChunkHeaderResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/EncodeBackupChunkHeader",
        &EncodeBackupChunkHeaderRequest {
            chunk_index: 3.0,
            chunk_type: 2,
            compressed: true,
            payload_length: 1024.0,
        },
    );
    let chunk_parsed: ParseBackupChunkHeaderResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/ParseBackupChunkHeader",
        &ParseBackupChunkHeaderRequest {
            bytes: chunk_encoded.header_bytes.clone(),
            expected_chunk_index: 3.0,
        },
    );
    assert_eq!(chunk_parsed.payload_length, 1024);
    assert_eq!(chunk_parsed.chunk_type, 2);
    assert!(chunk_parsed.compressed);
    assert_eq!(chunk_parsed.chunk_index, 3);

    let iv_resp: DeriveBackupChunkIvResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/DeriveBackupChunkIv",
        &DeriveBackupChunkIvRequest {
            base_iv,
            chunk_index: 3.0,
        },
    );
    assert_eq!(iv_resp.iv.len(), 12);
    assert_eq!(iv_resp.iv[11], 0x22 ^ 3);

    let aad_resp: BuildBackupChunkAadResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/BuildBackupChunkAad",
        &BuildBackupChunkAadRequest {
            file_header_bytes: encoded.header_bytes,
            chunk_header_bytes: chunk_encoded.header_bytes,
        },
    );
    assert_eq!(aad_resp.aad.len(), 68);
}

#[test]
fn ddl_validator_extracts_columns_and_rejects_injection() {
    let ok: ValidateBackupCreateStatementResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/ValidateBackupCreateStatement",
        &ValidateBackupCreateStatementRequest {
            kind: ProtoCreateKind::Table.into(),
            name: "notes".to_owned(),
            sql: "/* head */ CREATE TABLE IF NOT EXISTS [notes] (\"id\" TEXT PRIMARY KEY, `title` TEXT DEFAULT '; -- ok', CONSTRAINT c UNIQUE (id)) STRICT; -- tail".to_owned(),
            has_table_name: false,
            table_name: String::new(),
        },
    );
    assert_eq!(ok.declared_columns, vec!["id", "title"]);

    let (code, message) = call_rpc_err(
        "tearleads.client.v1.ClientBackupService/ValidateBackupCreateStatement",
        &ValidateBackupCreateStatementRequest {
            kind: ProtoCreateKind::Table.into(),
            name: "notes".to_owned(),
            sql: "CREATE TABLE notes (id TEXT); DELETE FROM trusted_user_identity_pins".to_owned(),
            has_table_name: false,
            table_name: String::new(),
        },
    );
    assert_eq!(code, i32::from(ErrorCode::InvalidArgument));
    assert!(message.contains("Backup schema"));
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

#[test]
fn rpc_rejects_unspecified_anchor_kind_and_merges_founders() {
    let (code, _) = call_rpc_err(
        "tearleads.client.v1.ClientBackupService/MergeSecurityAnchorTable",
        &MergeSecurityAnchorTableRequest {
            kind: SecurityAnchorKind::Unspecified.into(),
            ..MergeSecurityAnchorTableRequest::default()
        },
    );
    assert_eq!(code, i32::from(ErrorCode::InvalidArgument));

    let str_field = |col: &str, val: &str| BackupSqlFieldMessage {
        column: col.to_owned(),
        value: Some(BackupSqlValueMessage {
            kind: Some(backup_sql_value_message::Kind::StringValue(val.to_owned())),
        }),
    };
    let founder_table = BackupTableMessage {
        name: "organization_founders".to_owned(),
        sql: "CREATE TABLE organization_founders (organization_id TEXT)".to_owned(),
        columns: vec![
            "organization_id".to_owned(),
            "user_id".to_owned(),
            "signing_key_fingerprint".to_owned(),
            "genesis_state_hash".to_owned(),
        ],
        rows: vec![BackupSqlRowMessage {
            fields: vec![
                str_field("organization_id", "org-1"),
                str_field("user_id", "user-1"),
                str_field("signing_key_fingerprint", "fp-1"),
                str_field("genesis_state_hash", "gen-1"),
            ],
        }],
    };
    let resp: MergeSecurityAnchorTableResponse = call_rpc(
        "tearleads.client.v1.ClientBackupService/MergeSecurityAnchorTable",
        &MergeSecurityAnchorTableRequest {
            kind: SecurityAnchorKind::OrganizationFounders.into(),
            has_current: true,
            current: Some(founder_table),
            has_restored: false,
            restored: None,
            now_ms: 0.0,
        },
    );
    assert!(resp.has_table);
    assert_eq!(resp.table.unwrap().rows.len(), 1);
}
