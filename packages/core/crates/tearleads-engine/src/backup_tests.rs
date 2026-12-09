#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::io::Write as _;

use flate2::Compression;
use flate2::write::GzEncoder;
use tearleads_client::backup::header::{
    BACKUP_HEADER_SIZE, encode_backup_chunk_header, encode_backup_file_header,
};
use tearleads_client::backup::table::{BackupRow, BackupSqlValue, BackupTable};
use tearleads_core::keying::base64::decode_canonical_base64;

use crate::backup::decoder::{decode_backup_archive, inspect_backup_manifest};
use crate::backup::validation::validate_backup_schema;
use crate::backup::{BACKUP_CHUNK_MANIFEST, EngineBackupError};
use crate::blobs::PureRustBulkCrypto;

// Real TypeScript `.tbu` v19 encrypted backup produced by `encodeBackupToSink`
// (password = "tbu-v19-interop-password", kdfIterations = 1000).
const TS_TBU_V19_B64: &str = "VEVBUkxFQURTQkFLABMAAQAAA+hDFOXI1c3kWygLqQHInk/1PHb3Y+5DYJmfeD03AAAAAAAAAAAAAAEOAAEAAAAAAADbcHoDb1irAxICgQDJt8vqlRvuuUuRFo9U9e2onkQCqrL/XXzeNjZcFvyTDAMZuY6pj6IzsF3BjOkkbxKyj77FsCQyQ+6rP0mgdkVuGZwIR4fOt2qPbQS8WtezOC255s2EodyuhXhrTZytBUWFfH+ibFmi2yPLJoyBiOS+S84p2jH0QKUua86NOmEgE5SJzJstJluWvnC1kFqqbR57s4i39fLWuNeRIJ5nPqPmxZtP48bv9Wv75gsy1a7W9yP1fBZFoRFK+K0UAlud4GSFL/PZUBV5LBARZp+yTUzWua+l378Plq1lxu2Y2NGI4q7mYQhRzWP72CDRe+DcI2HGGJ/ZoFvr9159jYetszu2MQIAAADeAQEAAAAAAAFkuY0FE0DuQBaFD3ta1EglMdypXiAuT6sfQK4iVmi8L1u2aoiEY7Ye16MOBD0734gmzXjsH1/6wFeK1DOwLNUVhQ+ScSNMnsqtCOabH8DigP9X1RtilW0B/rRB/0+OgRBAk7YMnzJYVQ3aqPxwfk4oSOZ/5gn1yhf2cKvhnBQ4um5znIXq0n+AJdUS6zqcp+9rrfvEtMun6JB8Tt2+4r57m1bnMzXEir8YFfO3uQxcWJZ8k9Z5iSOo5qHLhc4GQzQXxTa5h7GLCChm99fZMVh4p/IXNvt7zAa8tSirkiYAAACRAgEAAAAAAAIn41GeShKWa12Ci52cJui42EiFSayioHUke4FJz+z5fagh/DHXRTseXF4kxsbVtPCYs1UtVK0qZE8Ssaw+pQgrUYpMd477LXCZbsZ0ow47roEXHp4Rn75D8nuJVPjtJ93WVVhflaNNufWyWeSyQvRm0NNBNbYMPHRD/Ep9MAG+xBi4rB3uNJXaP7k44VKCkxH8AAAAnQMAAAAAAAADg4vqSKihi9Yh9UzqicccNCPYfNSPDh9G/YYbU2P0jr0fkqIzbbyxRJhCxGzsT+/RCartMgXpdI1hbWkAYywthZhg8OH8qAEw+TKJfp3q2F8XaLzMASXUzfHdaoKCGg67vmdW8NB5aAh4ZTNjFLIVbT+ZcQUdS45B4Hgeu09AobzpgpwGNbk3LwEoP3/VyVQZX1muqdWC10MdSyu/DgAAAGEEAQAAAAAABFNeQInZcBof5QCQz1V7cveEHt63MsxohKhyKbK+6+0hcrVEBTpZPbS0iM7++Ns2r3UjeuCB4rJ6JZBBS0r0uQjUFc4+n83Xv3JFbbuRxGCta4S3Pnz8G+MW2fA+fqHSJH0=";

#[test]
fn decodes_real_typescript_tbu_v19_encrypted_archive_and_refuses_tampering() {
    let bytes = decode_canonical_base64(TS_TBU_V19_B64).unwrap();
    let crypto = PureRustBulkCrypto;

    let (hdr, manifest) =
        inspect_backup_manifest(&crypto, &bytes, Some("tbu-v19-interop-password")).unwrap();
    assert!(hdr.encrypted);
    assert_eq!(hdr.kdf_iterations, 1000);
    assert_eq!(
        manifest.source.database_id.as_deref(),
        Some("db-ts-interop")
    );
    assert_eq!(manifest.missing_blob_storage_keys, vec!["att/missing-one"]);

    let decoded = decode_backup_archive(&crypto, &bytes, Some("tbu-v19-interop-password")).unwrap();
    assert_eq!(decoded.tables.len(), 1);
    assert_eq!(decoded.tables[0].name, "demo_items");
    assert_eq!(decoded.tables[0].rows.len(), 2);
    assert_eq!(
        decoded.tables[0].rows[0].get("name"),
        Some(&BackupSqlValue::String("Alpha".to_owned()))
    );
    assert_eq!(decoded.indexes.len(), 1);
    assert_eq!(decoded.indexes[0].name, "idx_demo_name");
    assert_eq!(decoded.blobs.len(), 1);
    assert_eq!(decoded.blobs[0].storage_key, "att/sha256-test");
    assert_eq!(
        decoded.blobs[0].bytes,
        b"Attachment binary bytes inside .tbu v19!"
    );

    // Wrong password, missing password, trailing bytes, truncation, flipped bit.
    assert!(matches!(
        decode_backup_archive(&crypto, &bytes, Some("wrong-pass")),
        Err(EngineBackupError::Authentication(_))
    ));
    assert!(matches!(
        decode_backup_archive(&crypto, &bytes, None),
        Err(EngineBackupError::Authentication(_))
    ));
    let mut with_trailing = bytes.clone();
    with_trailing.push(0x00);
    assert!(matches!(
        decode_backup_archive(&crypto, &with_trailing, Some("tbu-v19-interop-password")),
        Err(EngineBackupError::InvalidArchive(_))
    ));
    let truncated = &bytes[..bytes.len() - 40];
    assert!(matches!(
        decode_backup_archive(&crypto, truncated, Some("tbu-v19-interop-password")),
        Err(EngineBackupError::InvalidArchive(_))
    ));
    let mut flipped = bytes.clone();
    flipped[BACKUP_HEADER_SIZE + 20] ^= 0x80;
    assert!(matches!(
        decode_backup_archive(&crypto, &flipped, Some("tbu-v19-interop-password")),
        Err(EngineBackupError::Authentication(_))
    ));
}

#[test]
fn rejects_gzip_decompression_bomb_above_32_mib() {
    // Compress 33 MiB of zeros into a small gzip stream (well under 33 MiB on disk).
    let mut gz = GzEncoder::new(Vec::new(), Compression::best());
    let zero_block = vec![0_u8; 1024 * 1024];
    for _ in 0..33 {
        gz.write_all(&zero_block).unwrap();
    }
    let bomb_body = gz.finish().unwrap();
    let file_header = encode_backup_file_header(false, None, &[], &[]).unwrap();
    #[allow(clippy::cast_precision_loss)]
    let chunk_header = encode_backup_chunk_header(
        0.0,
        u32::from(BACKUP_CHUNK_MANIFEST),
        true,
        bomb_body.len() as f64,
    )
    .unwrap();
    let mut archive = Vec::with_capacity(file_header.len() + chunk_header.len() + bomb_body.len());
    archive.extend_from_slice(&file_header);
    archive.extend_from_slice(&chunk_header);
    archive.extend_from_slice(&bomb_body);

    let err = decode_backup_archive(&PureRustBulkCrypto, &archive, None).unwrap_err();
    assert!(
        err.to_string().contains("exceeds the"),
        "unexpected bomb error: {err}"
    );
}

#[test]
fn rejects_obsolete_or_malformed_principal_identity_backup_tables() {
    // Missing `identity_bundle_format` column must be refused as obsolete.
    let obsolete = BackupTable {
        name: "principal_history_stages".to_owned(),
        sql: r#"CREATE TABLE "principal_history_stages" ("id" TEXT PRIMARY KEY, "current_json" TEXT NOT NULL)"#.to_owned(),
        columns: vec!["id".to_owned(), "current_json".to_owned()],
        rows: Vec::new(),
    };
    let err = validate_backup_schema(&[obsolete], &[]).unwrap_err();
    assert!(err.to_string().contains("obsolete principal identity"));

    // Row with bad nested projection fingerprint (uppercase) must be refused.
    let bad_proj = BackupTable {
        name: "principal_history_stages".to_owned(),
        sql: r#"CREATE TABLE "principal_history_stages" ("id" TEXT PRIMARY KEY, "identity_bundle_format" INTEGER NOT NULL, "current_json" TEXT NOT NULL)"#.to_owned(),
        columns: vec![
            "id".to_owned(),
            "identity_bundle_format".to_owned(),
            "current_json".to_owned(),
        ],
        rows: vec![BackupRow {
            fields: vec![
                ("id".to_owned(), BackupSqlValue::String("s1".to_owned())),
                (
                    "identity_bundle_format".to_owned(),
                    BackupSqlValue::Number(1.0),
                ),
                (
                    "current_json".to_owned(),
                    BackupSqlValue::String(
                        r#"{"currentState":{},"currentPayload":{},"currentProjection":[{"userId":"alice","role":"admin","identityBundleFingerprint":"NOT_HEX"}],"currentGrants":[],"currentMemberEnvelopes":[]}"#.to_owned(),
                    ),
                ),
            ],
        }],
    };
    let err = validate_backup_schema(&[bad_proj], &[]).unwrap_err();
    assert!(err.to_string().contains("invalid principal identity data"));

    // Valid row passes cleanly.
    let good_fp = "a".repeat(64);
    let ok = BackupTable {
        name: "principal_history_stages".to_owned(),
        sql: r#"CREATE TABLE "principal_history_stages" ("id" TEXT PRIMARY KEY, "identity_bundle_format" INTEGER NOT NULL, "current_json" TEXT NOT NULL)"#.to_owned(),
        columns: vec![
            "id".to_owned(),
            "identity_bundle_format".to_owned(),
            "current_json".to_owned(),
        ],
        rows: vec![BackupRow {
            fields: vec![
                ("id".to_owned(), BackupSqlValue::String("s1".to_owned())),
                (
                    "identity_bundle_format".to_owned(),
                    BackupSqlValue::Number(1.0),
                ),
                (
                    "current_json".to_owned(),
                    BackupSqlValue::String(format!(
                        r#"{{"currentState":{{}},"currentPayload":{{}},"currentProjection":[{{"userId":"alice","role":"admin","identityBundleFingerprint":"{good_fp}"}}],"currentGrants":[],"currentMemberEnvelopes":[]}}"#
                    )),
                ),
            ],
        }],
    };
    validate_backup_schema(&[ok], &[]).unwrap();
}

#[test]
fn rejects_undeclared_extra_column_in_table_rows_chunk() {
    use crate::backup::{BACKUP_CHUNK_END, BACKUP_CHUNK_SCHEMA, BACKUP_CHUNK_TABLE_ROWS};

    let push_chunk = |out: &mut Vec<u8>, idx: u32, kind: u8, json: &str| {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(json.as_bytes()).unwrap();
        let body = gz.finish().unwrap();
        #[allow(clippy::cast_precision_loss)]
        let ch =
            encode_backup_chunk_header(f64::from(idx), u32::from(kind), true, body.len() as f64)
                .unwrap();
        out.extend_from_slice(&ch);
        out.extend_from_slice(&body);
    };
    let mut archive = encode_backup_file_header(false, None, &[], &[])
        .unwrap()
        .to_vec();
    push_chunk(
        &mut archive,
        0,
        BACKUP_CHUNK_MANIFEST,
        r#"{"createdAt":"2026-06-15T10:00:00.000Z","format":"tearleads.local-backup.manifest","missingBlobStorageKeys":[],"source":{"databaseId":null,"signingFingerprint":null,"userAgent":null},"summary":{"blobBytes":0,"blobCount":0,"missingBlobCount":0,"rowCount":1,"tableCount":1},"version":19}"#,
    );
    push_chunk(
        &mut archive,
        1,
        BACKUP_CHUNK_SCHEMA,
        r#"{"indexes":[],"tables":[{"columns":["id"],"name":"t1","sql":"CREATE TABLE \"t1\" (\"id\" TEXT PRIMARY KEY)"}]}"#,
    );
    push_chunk(
        &mut archive,
        2,
        BACKUP_CHUNK_TABLE_ROWS,
        r#"{"rows":[{"id":"r1","sneaky_extra":"boom"}],"tableName":"t1"}"#,
    );
    push_chunk(
        &mut archive,
        3,
        BACKUP_CHUNK_END,
        r#"{"summary":{"blobBytes":0,"blobCount":0,"missingBlobCount":0,"rowCount":1,"tableCount":1}}"#,
    );

    let err = decode_backup_archive(&PureRustBulkCrypto, &archive, None).unwrap_err();
    assert!(
        err.to_string().contains("undeclared column"),
        "unexpected error: {err}"
    );
}
