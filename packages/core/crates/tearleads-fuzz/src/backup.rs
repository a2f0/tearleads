//! Property and fuzz harnesses for `.tbu` v19 backup header framing, SQLite DDL
//! validation, and monotonic security-anchor restore merges.

use tearleads_client::backup::BackupError;
use tearleads_client::backup::anchors::merge_access_manifest_checkpoints;
use tearleads_client::backup::anchors_pins::{
    merge_organization_founders, merge_trusted_identity_pins,
};
use tearleads_client::backup::anchors_terminal::merge_document_purge_checkpoints;
use tearleads_client::backup::header::{
    BACKUP_CHUNK_HEADER_SIZE, BACKUP_HEADER_SIZE, BACKUP_IV_BYTES, BACKUP_KDF_MAX_ITERATIONS,
    BACKUP_KDF_MIN_ITERATIONS, BACKUP_SALT_BYTES, MAX_BACKUP_CHUNK_PAYLOAD_BYTES,
    build_backup_chunk_aad, derive_backup_chunk_iv, encode_backup_chunk_header,
    encode_backup_file_header, parse_backup_chunk_header, parse_backup_file_header,
};
use tearleads_client::backup::schema::{BackupCreateKind, validate_create_statement};
use tearleads_client::backup::table::{
    BackupRow, BackupSqlValue, BackupTable, is_canonical_iso_timestamp, parse_iso_timestamp_ms,
};

fn row_of(pairs: &[(&str, BackupSqlValue)]) -> BackupRow {
    BackupRow {
        fields: pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.clone()))
            .collect(),
    }
}

fn hex_hash(seed: u8) -> String {
    format!("{seed:02x}").repeat(32)
}

pub(crate) fn check_backup_header_parsers_arbitrary_bytes(input: &(Vec<u8>, u32)) {
    let (bytes, expected_index) = input;
    let _ = parse_backup_file_header(bytes);
    let _ = parse_backup_chunk_header(bytes, f64::from(*expected_index));
    let _ = derive_backup_chunk_iv(bytes, f64::from(*expected_index));
}

#[test]
fn fuzz_backup_header_parsers_arbitrary_bytes_never_panic() {
    // Untrusted arbitrary bytes never panic.
    bolero::check!()
        .with_type::<(Vec<u8>, u32)>()
        .for_each(check_backup_header_parsers_arbitrary_bytes);
}

#[test]
fn fuzz_backup_file_and_chunk_headers_roundtrip_and_tamper() {
    // Valid file headers round-trip and reject reserved-byte / unknown-flag tampering.
    bolero::check!()
        .with_type::<(
            bool,
            u32,
            [u8; BACKUP_SALT_BYTES],
            [u8; BACKUP_IV_BYTES],
            u32,
            u8,
            bool,
            u32,
        )>()
        .for_each(
            |(encrypted, raw_iters, salt, base_iv, chunk_index, raw_type, compressed, raw_len)| {
                let iterations = BACKUP_KDF_MIN_ITERATIONS
                    + (*raw_iters % (BACKUP_KDF_MAX_ITERATIONS - BACKUP_KDF_MIN_ITERATIONS + 1));
                let file_header = encode_backup_file_header(
                    *encrypted,
                    encrypted.then_some(f64::from(iterations)),
                    if *encrypted { salt } else { &[] },
                    if *encrypted { base_iv } else { &[] },
                )
                .expect("valid header parameters must encode");
                let parsed =
                    parse_backup_file_header(&file_header).expect("encoded header must parse");
                assert_eq!(parsed.encrypted, *encrypted);
                assert_eq!(parsed.raw_header_bytes, file_header);
                if *encrypted {
                    assert_eq!(parsed.kdf_iterations, iterations);
                    assert_eq!(parsed.salt, *salt);
                    assert_eq!(parsed.base_iv, *base_iv);
                } else {
                    assert_eq!(parsed.kdf_iterations, 0);
                }

                // Non-zero reserved byte must always be refused.
                let mut bad_reserved = file_header;
                bad_reserved[BACKUP_HEADER_SIZE - 1] ^= 0x01;
                assert!(parse_backup_file_header(&bad_reserved).is_err());

                // Chunk header round-trip and sequence binding.
                let chunk_type = u32::from(*raw_type % 5);
                let payload_len = *raw_len % (MAX_BACKUP_CHUNK_PAYLOAD_BYTES + 1);
                let chunk_header = encode_backup_chunk_header(
                    f64::from(*chunk_index),
                    chunk_type,
                    *compressed,
                    f64::from(payload_len),
                )
                .expect("valid chunk header must encode");
                let parsed_chunk =
                    parse_backup_chunk_header(&chunk_header, f64::from(*chunk_index))
                        .expect("encoded chunk header must parse");
                assert_eq!(parsed_chunk.chunk_index, *chunk_index);
                assert_eq!(u32::from(parsed_chunk.chunk_type), chunk_type);
                assert_eq!(parsed_chunk.compressed, *compressed);
                assert_eq!(parsed_chunk.payload_length, payload_len);

                // Wrong expected sequence index must always fail.
                let wrong_index = chunk_index.wrapping_add(1);
                assert!(parse_backup_chunk_header(&chunk_header, f64::from(wrong_index)).is_err());

                // AAD assembly is exact concatenation of file || chunk headers.
                let aad = build_backup_chunk_aad(&file_header, &chunk_header)
                    .expect("valid headers must assemble AAD");
                assert_eq!(&aad[..BACKUP_HEADER_SIZE], &file_header);
                assert_eq!(
                    &aad[BACKUP_HEADER_SIZE..BACKUP_HEADER_SIZE + BACKUP_CHUNK_HEADER_SIZE],
                    &chunk_header
                );
            },
        );
}

pub(crate) fn check_backup_ddl_validator(input: &(String, String, bool)) {
    let (name, sql, is_index) = input;
    let kind = if *is_index {
        BackupCreateKind::Index
    } else {
        BackupCreateKind::Table
    };
    let _ = validate_create_statement(kind, name, sql, is_index.then_some("items"));

    // Multi-statement and forbidden DDL statements must never pass.
    let injected_drop = format!("CREATE TABLE t (id TEXT); DROP TABLE {name}");
    assert!(validate_create_statement(BackupCreateKind::Table, "t", &injected_drop, None).is_err());

    let injected_trigger = format!("CREATE TRIGGER {name} AFTER INSERT ON t BEGIN SELECT 1; END");
    assert!(
        validate_create_statement(BackupCreateKind::Table, name, &injected_trigger, None).is_err()
    );

    let injected_nul = format!("CREATE TABLE t (id TEXT)\0{sql}");
    assert!(validate_create_statement(BackupCreateKind::Table, "t", &injected_nul, None).is_err());

    // ISO-8601 timestamp parser must never panic on arbitrary text.
    let _ = parse_iso_timestamp_ms(sql);
    if is_canonical_iso_timestamp(sql) {
        assert!(parse_iso_timestamp_ms(sql).is_some());
    }
}

#[test]
fn fuzz_backup_ddl_validator_never_panics_and_rejects_injections() {
    bolero::check!()
        .with_type::<(String, String, bool)>()
        .for_each(check_backup_ddl_validator);
}

#[test]
fn fuzz_backup_access_manifest_checkpoint_merge_monotonicity() {
    bolero::check!()
        .with_type::<(u16, u16, u8, u8)>()
        .for_each(|(raw_local, raw_restored, h1, h2)| {
            let local_epoch = u32::from(*raw_local % 500) + 1;
            let restored_epoch = u32::from(*raw_restored % 500) + 1;
            let local_hash = hex_hash(*h1);
            let restored_hash = hex_hash(*h2);

            let make_table = |epoch: u32, hash: String| BackupTable {
                name: "access_manifest_checkpoints".to_owned(),
                sql: "CREATE TABLE access_manifest_checkpoints (object_kind TEXT, organization_id TEXT, object_id TEXT, epoch INTEGER, manifest_hash TEXT, updated_at INTEGER)".to_owned(),
                columns: vec![
                    "object_kind".to_owned(),
                    "organization_id".to_owned(),
                    "object_id".to_owned(),
                    "epoch".to_owned(),
                    "manifest_hash".to_owned(),
                    "updated_at".to_owned(),
                ],
                rows: vec![row_of(&[
                    ("object_kind", BackupSqlValue::String("container".to_owned())),
                    ("organization_id", BackupSqlValue::String("org-1".to_owned())),
                    ("object_id", BackupSqlValue::String("c-1".to_owned())),
                    ("epoch", BackupSqlValue::Number(f64::from(epoch))),
                    ("manifest_hash", BackupSqlValue::String(hash)),
                    ("updated_at", BackupSqlValue::String("2026-01-01T00:00:00.000Z".to_owned())),
                ])],
            };

            let current = make_table(local_epoch, local_hash);
            let restored = make_table(restored_epoch, restored_hash);
            let merged = merge_access_manifest_checkpoints(Some(&current), Some(&restored));

            if local_epoch == restored_epoch && h1 != h2 {
                assert!(
                    merged.is_err(),
                    "same-epoch differing hashes must be refused as equivocation"
                );
            } else {
                let merged = merged.expect("non-conflicting checkpoints must merge");
                assert_eq!(
                    merged.own.as_ref(),
                    Some(&current),
                    "a file must not change a checkpoint of this device"
                );
                let from_file: Vec<i64> = merged.from_file.iter().map(|it| it.position).collect();
                let further = (restored_epoch > local_epoch).then_some(i64::from(restored_epoch));
                assert_eq!(from_file, Vec::from_iter(further));
            }
        });
}

#[test]
fn fuzz_backup_purge_and_founder_anchors() {
    bolero::check!()
        .with_type::<(u8, u8, u8, u8)>()
        .for_each(|(m1, m2, p1, p2)| {
            // Document purge checkpoints: any hash mismatch returns structured PurgeConflict.
            let make_purge = |mh: u8, ph: u8| BackupTable {
                name: "document_purge_checkpoints".to_owned(),
                sql: "CREATE TABLE document_purge_checkpoints (document_id TEXT, organization_id TEXT, document_manifest_hash TEXT, purge_event_hash TEXT, updated_at TEXT)".to_owned(),
                columns: vec![
                    "document_id".to_owned(),
                    "organization_id".to_owned(),
                    "document_manifest_hash".to_owned(),
                    "purge_event_hash".to_owned(),
                    "updated_at".to_owned(),
                ],
                rows: vec![row_of(&[
                    ("document_id", BackupSqlValue::String("doc-1".to_owned())),
                    ("organization_id", BackupSqlValue::String("org-1".to_owned())),
                    ("document_manifest_hash", BackupSqlValue::String(hex_hash(mh))),
                    ("purge_event_hash", BackupSqlValue::String(hex_hash(ph))),
                    (
                        "updated_at",
                        BackupSqlValue::String("2026-01-01T00:00:00.000Z".to_owned()),
                    ),
                ])],
            };
            let purge_res = merge_document_purge_checkpoints(
                Some(&make_purge(*m1, *p1)),
                Some(&make_purge(*m2, *p2)),
            );
            if m1 == m2 && p1 == p2 {
                assert!(purge_res.is_ok());
            } else {
                assert!(matches!(purge_res, Err(BackupError::PurgeConflict(_))));
            }

            // Organization founders: immutable genesis binding cannot equivocate.
            let make_founder = |fp: u8| BackupTable {
                name: "organization_founders".to_owned(),
                sql: "CREATE TABLE organization_founders (organization_id TEXT)".to_owned(),
                columns: vec![
                    "organization_id".to_owned(),
                    "user_id".to_owned(),
                    "signing_key_fingerprint".to_owned(),
                    "genesis_state_hash".to_owned(),
                ],
                rows: vec![row_of(&[
                    ("organization_id", BackupSqlValue::String("org-1".to_owned())),
                    ("user_id", BackupSqlValue::String("alice".to_owned())),
                    ("signing_key_fingerprint", BackupSqlValue::String(hex_hash(fp))),
                    ("genesis_state_hash", BackupSqlValue::String(hex_hash(fp))),
                ])],
            };
            let founder_res = merge_organization_founders(
                Some(&make_founder(*p1)),
                Some(&make_founder(*p2)),
            );
            assert_eq!(founder_res.is_ok(), p1 == p2);
        });
}

#[test]
fn fuzz_backup_trusted_identity_pins_keep_this_devices_word() {
    bolero::check!().with_type::<(u8, u8, u8, u8)>().for_each(
        |(fp_local, fp_restored, prov_local, prov_restored)| {
            let provenance_name = |code: u8| match code % 3 {
                0 => "observed",
                1 => "link",
                _ => "self",
            };
            let local_prov = provenance_name(*prov_local);
            let restored_prov = provenance_name(*prov_restored);
            let make_pin = |fp: u8, prov: &str| BackupTable {
                name: "trusted_user_identity_pins".to_owned(),
                sql: "CREATE TABLE trusted_user_identity_pins (identity_trust_domain TEXT)"
                    .to_owned(),
                columns: vec![
                    "identity_trust_domain".to_owned(),
                    "user_id".to_owned(),
                    "format_version".to_owned(),
                    "signing_suite".to_owned(),
                    "signing_public_key".to_owned(),
                    "signing_key_fingerprint".to_owned(),
                    "encapsulation_suite".to_owned(),
                    "encapsulation_public_key".to_owned(),
                    "encapsulation_key_fingerprint".to_owned(),
                    "first_seen_at".to_owned(),
                    "provenance".to_owned(),
                ],
                rows: vec![row_of(&[
                    (
                        "identity_trust_domain",
                        BackupSqlValue::String("prod".to_owned()),
                    ),
                    ("user_id", BackupSqlValue::String("alice".to_owned())),
                    ("format_version", BackupSqlValue::Number(1.0)),
                    (
                        "signing_suite",
                        BackupSqlValue::String("ML-DSA-87".to_owned()),
                    ),
                    (
                        "signing_public_key",
                        BackupSqlValue::String("pk-sig".to_owned()),
                    ),
                    (
                        "signing_key_fingerprint",
                        BackupSqlValue::String(hex_hash(fp)),
                    ),
                    (
                        "encapsulation_suite",
                        BackupSqlValue::String("ML-KEM-1024".to_owned()),
                    ),
                    (
                        "encapsulation_public_key",
                        BackupSqlValue::String("pk-kem".to_owned()),
                    ),
                    (
                        "encapsulation_key_fingerprint",
                        BackupSqlValue::String(hex_hash(fp)),
                    ),
                    (
                        "first_seen_at",
                        BackupSqlValue::String("2026-01-01T00:00:00.000Z".to_owned()),
                    ),
                    ("provenance", BackupSqlValue::String(prov.to_owned())),
                ])],
            };
            let pin_res = merge_trusted_identity_pins(
                Some(&make_pin(*fp_local, local_prov)),
                Some(&make_pin(*fp_restored, restored_prov)),
            );
            if fp_local == fp_restored {
                let merged = pin_res.expect("matching pins must merge").unwrap();
                assert_eq!(
                    merged.rows[0].get("provenance"),
                    Some(&BackupSqlValue::String(local_prov.to_owned())),
                    "a file does not change what this device established"
                );
            } else if restored_prov == "observed" && matches!(local_prov, "link" | "self") {
                let merged = pin_res
                    .expect("verified local pin must supersede stale backup observed pin")
                    .unwrap();
                assert_eq!(
                    merged.rows[0].get("signing_key_fingerprint"),
                    Some(&BackupSqlValue::String(hex_hash(*fp_local))),
                    "verified local pin must keep its own keys"
                );
                assert_eq!(
                    merged.rows[0].get("provenance"),
                    Some(&BackupSqlValue::String(local_prov.to_owned())),
                    "verified local provenance must stay intact"
                );
            } else {
                assert!(
                    pin_res.is_err(),
                    "differing pinned key fingerprints must fail"
                );
            }
        },
    );
}
