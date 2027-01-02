use super::anchors::{merge_access_manifest_checkpoints, merge_principal_policy_checkpoints};
use super::anchors_pins::{
    merge_organization_founders, merge_principal_grant_retirements, merge_trusted_identity_pins,
};
use super::anchors_terminal::{
    derive_security_incident_id, merge_security_incidents, retain_security_incident_rows,
};
use super::header::{
    BACKUP_HEADER_SIZE, encode_backup_chunk_header, encode_backup_file_header,
    parse_backup_chunk_header, parse_backup_file_header,
};
use super::schema::{BackupCreateKind, validate_create_statement};
use super::table::{BackupRow, BackupSqlValue, BackupTable, parse_iso_timestamp_ms};
use crate::repos::restored_checkpoints::RestoredCheckpoint;

pub(super) fn str_val(s: &str) -> BackupSqlValue {
    BackupSqlValue::String(s.to_owned())
}

pub(super) fn num_val(n: f64) -> BackupSqlValue {
    BackupSqlValue::Number(n)
}

pub(super) fn make_row(fields: Vec<(&str, BackupSqlValue)>) -> BackupRow {
    BackupRow {
        fields: fields.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
    }
}

/// A table that has the columns of its first row.
pub(super) fn make_table(name: &str, rows: Vec<BackupRow>) -> BackupTable {
    let columns = rows[0].fields.iter().map(|(column, _)| column.clone());
    BackupTable {
        name: name.to_owned(),
        sql: format!("CREATE TABLE {name} (id TEXT)"),
        columns: columns.collect(),
        rows,
    }
}

/// A table with one row, which holds only text.
fn text_table(name: &str, fields: &[(&str, &str)]) -> BackupTable {
    let fields = fields.iter().map(|(column, text)| (*column, str_val(text)));
    make_table(name, vec![make_row(fields.collect())])
}

#[test]
fn header_and_chunk_refusal_paths() {
    let mut header = encode_backup_file_header(true, Some(600_000.0), &[1; 16], &[2; 12]).unwrap();
    // Corrupt reserved byte
    header[50] = 1;
    assert!(parse_backup_file_header(&header).is_err());

    // Unsupported flags
    let mut bad_flags = encode_backup_file_header(false, None, &[], &[]).unwrap();
    bad_flags[15] = 0x02;
    assert!(parse_backup_file_header(&bad_flags).is_err());

    // Unsupported version
    let mut bad_ver = encode_backup_file_header(false, None, &[], &[]).unwrap();
    bad_ver[13] = 18;
    assert!(parse_backup_file_header(&bad_ver).is_err());

    // Unencrypted header with non-zero salt
    let mut dirty_plain = encode_backup_file_header(false, None, &[], &[]).unwrap();
    dirty_plain[20] = 9;
    assert!(parse_backup_file_header(&dirty_plain).is_err());

    // Out-of-bounds KDF iterations
    assert!(encode_backup_file_header(true, Some(999.0), &[1; 16], &[2; 12]).is_err());
    assert!(encode_backup_file_header(true, Some(2_000_001.0), &[1; 16], &[2; 12]).is_err());

    // Chunk header refusals: flags, reserved, type, sequence, truncation
    let mut chunk = encode_backup_chunk_header(0.0, 0, true, 16.0).unwrap();
    assert!(parse_backup_chunk_header(&chunk[..11], 0.0).is_err());
    assert!(parse_backup_chunk_header(&chunk, 1.0).is_err());
    chunk[5] = 0x02;
    assert!(parse_backup_chunk_header(&chunk, 0.0).is_err());
    chunk[5] = 0x01;
    chunk[6] = 0x01;
    assert!(parse_backup_chunk_header(&chunk, 0.0).is_err());
    chunk[6] = 0;
    chunk[4] = 9;
    assert!(parse_backup_chunk_header(&chunk, 0.0).is_err());
    assert_eq!(header.len(), BACKUP_HEADER_SIZE);
}

#[test]
fn ddl_rejects_non_sqlite_unicode_whitespace_and_edge_attacks() {
    // SQLite lexer does not treat BOM (U+FEFF), NEL (U+0085), or NBSP (U+00A0) as whitespace.
    for bad in [
        "CREATE\u{feff}TABLE notes (id TEXT)",
        "CREATE\u{0085}TABLE notes (id TEXT)",
        "CREATE\u{00a0}TABLE notes (id TEXT)",
        "CREATE TEMP TABLE notes (id TEXT)",
        "CREATE VIRTUAL TABLE notes USING fts5(id)",
        "CREATE TABLE notes AS SELECT * FROM documents",
        "CREATE TABLE notes (id TEXT)\0; DROP TABLE documents",
        "CREATE TABLE notes (id TEXT DEFAULT 'unterminated)",
        "CREATE TABLE notes (id TEXT); /* unterminated",
    ] {
        assert!(
            validate_create_statement(BackupCreateKind::Table, "notes", bad, None).is_err(),
            "expected refusal for {bad:?}"
        );
    }

    assert!(
        validate_create_statement(
            BackupCreateKind::Index,
            "idx",
            "CREATE INDEX idx ON other_table (id)",
            Some("notes"),
        )
        .is_err()
    );
}

#[test]
fn iso_timestamp_validation_handles_valid_and_invalid_dates() {
    assert_eq!(parse_iso_timestamp_ms("1970-01-01T00:00:00.000Z"), Some(0));
    assert_eq!(parse_iso_timestamp_ms("1970-01-01 00:00:00"), Some(0));
    assert_eq!(parse_iso_timestamp_ms("1970-01-01T02:00:00+02:00"), Some(0));
    assert!(parse_iso_timestamp_ms("2024-02-29T00:00:00Z").is_some());
    assert!(parse_iso_timestamp_ms("2026-02-29T00:00:00Z").is_none());
    assert!(parse_iso_timestamp_ms("2026-13-01T00:00:00Z").is_none());
    assert!(parse_iso_timestamp_ms("not-a-time").is_none());
}

#[test]
fn a_file_changes_no_access_manifest_checkpoint_of_this_device() {
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let checkpoint = |epoch: f64, hash: &str| {
        let row = make_row(vec![
            ("object_kind", str_val("document")),
            ("organization_id", str_val("org-1")),
            ("object_id", str_val("doc-1")),
            ("epoch", num_val(epoch)),
            ("manifest_hash", str_val(hash)),
            ("updated_at", str_val("2026-07-15T12:00:00.000Z")),
        ]);
        make_table("access_manifest_checkpoints", vec![row])
    };
    let cur = checkpoint(3.0, &hash_a);
    let older = checkpoint(2.0, &hash_b);
    let forked = checkpoint(3.0, &hash_b);
    let newer = checkpoint(4.0, &hash_b);
    let from_newer = RestoredCheckpoint {
        object_kind: "document".to_owned(),
        object_id: "doc-1".to_owned(),
        organization_id: "org-1".to_owned(),
        position: 4,
        hash: hash_b.clone(),
    };
    // Whatever the file says, this device keeps its own.
    for (file, from_file) in [
        (&older, vec![]),
        (&cur, vec![]),
        (&newer, vec![from_newer.clone()]),
    ] {
        let merged = merge_access_manifest_checkpoints(Some(&cur), Some(file)).unwrap();
        assert_eq!(merged.own.as_ref(), Some(&cur));
        assert_eq!(merged.from_file, from_file);
    }
    let first = merge_access_manifest_checkpoints(None, Some(&newer)).unwrap();
    assert_eq!(first.own.unwrap().rows, []);
    assert_eq!(first.from_file, [from_newer]);
    assert!(merge_access_manifest_checkpoints(Some(&cur), Some(&forked)).is_err());
}

#[test]
fn a_file_changes_no_principal_policy_checkpoint_of_this_device() {
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let group = |organization: &str, state: Option<(f64, &str)>| {
        let (version, hash, time) = match state {
            Some((version, hash)) => (
                num_val(version),
                str_val(hash),
                str_val("2026-07-15T12:00:00.000Z"),
            ),
            None => (
                BackupSqlValue::Null,
                BackupSqlValue::Null,
                BackupSqlValue::Null,
            ),
        };
        let row = make_row(vec![
            ("principal_type", str_val("group")),
            ("principal_id", str_val("grp-1")),
            ("organization_id", str_val(organization)),
            ("version", version),
            ("state_hash", hash),
            ("updated_at", time),
        ]);
        make_table("principal_policy_checkpoints", vec![row])
    };
    let cur_p = group("org-1", Some((2.0, &hash_a)));
    let unpin_p = group("org-1", None);
    let bad_owner_p = group("org-2", Some((5.0, &hash_b)));
    let from_pinned = RestoredCheckpoint {
        object_kind: "group".to_owned(),
        object_id: "grp-1".to_owned(),
        organization_id: "org-1".to_owned(),
        position: 2,
        hash: hash_a,
    };
    // A file's version does not become that of a group which this device only knows of.
    let merged = merge_principal_policy_checkpoints(Some(&unpin_p), Some(&cur_p)).unwrap();
    assert_eq!(merged.own.as_ref(), Some(&unpin_p));
    assert_eq!(merged.from_file, [from_pinned]);
    // A file that names no version says nothing to compare.
    let merged = merge_principal_policy_checkpoints(None, Some(&unpin_p)).unwrap();
    assert_eq!(merged.own.unwrap().rows, []);
    assert_eq!(merged.from_file, []);
    // Unpinned never clears an existing pin.
    let kept = merge_principal_policy_checkpoints(Some(&cur_p), Some(&unpin_p)).unwrap();
    assert_eq!(kept.own.as_ref(), Some(&cur_p));
    assert_eq!(kept.from_file, []);
    // Organization ownership disagreement is refused.
    assert!(merge_principal_policy_checkpoints(Some(&cur_p), Some(&bad_owner_p)).is_err());
}

#[test]
fn trusted_identity_pins_enforce_invariants() {
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let pin_of = |user: &str, provenance: &str| {
        let row = make_row(vec![
            ("identity_trust_domain", str_val("domain-1")),
            ("user_id", str_val(user)),
            ("format_version", num_val(1.0)),
            ("signing_suite", str_val("ML-DSA-87")),
            ("signing_public_key", str_val("pk-sig")),
            ("signing_key_fingerprint", str_val(&hash_a)),
            ("encapsulation_suite", str_val("ML-KEM-1024")),
            ("encapsulation_public_key", str_val("pk-enc")),
            ("encapsulation_key_fingerprint", str_val(&hash_b)),
            ("first_seen_at", str_val("2026-07-15T12:00:00.000Z")),
            ("provenance", str_val(provenance)),
        ]);
        make_table("trusted_user_identity_pins", vec![row])
    };

    // A file neither raises nor lowers how this device established a pin, and a pin that
    // only the file has is one that a server named.
    let pin = |provenance: &str| pin_of("u1", provenance);
    let cur = pin("observed");
    for in_the_file in ["observed", "link", "self"] {
        let file = pin(in_the_file);
        for (device, expected) in [
            (None, "observed"),
            (Some("observed"), "observed"),
            (Some("link"), "link"),
            (Some("self"), "self"),
        ] {
            let device = device.map(pin);
            let merged = merge_trusted_identity_pins(device.as_ref(), Some(&file));
            assert_eq!(
                merged.unwrap().unwrap().rows[0].get("provenance"),
                Some(&str_val(expected)),
                "{device:?} {in_the_file}"
            );
        }
    }
    assert!(merge_trusted_identity_pins(None, Some(&pin("checked"))).is_err());

    // One user per signing key within a trust domain.
    let other_user_same_key = pin_of("u2", "self");
    assert!(merge_trusted_identity_pins(Some(&cur), Some(&other_user_same_key)).is_err());
}

#[test]
fn founders_and_retirements_enforce_invariants() {
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    // Founder disagreement refused.
    let founder = |user: &str| {
        text_table(
            "organization_founders",
            &[
                ("organization_id", "org-1"),
                ("user_id", user),
                ("signing_key_fingerprint", &hash_a),
                ("genesis_state_hash", &hash_b),
            ],
        )
    };
    let (f1, f2) = (founder("u1"), founder("u2"));
    assert!(merge_organization_founders(Some(&f1), Some(&f2)).is_err());

    // Retirement union preserves local observation.
    let retirement = |principal: &str, hash: &str| {
        text_table(
            "principal_grant_retirements",
            &[
                ("organization_id", "org-1"),
                ("container_id", "c-1"),
                ("principal_id", principal),
                ("policy_state_hash", hash),
            ],
        )
    };
    let r1 = retirement("p-local", &hash_a);
    let r2 = retirement("p-restored", &hash_b);
    let merged_r = merge_principal_grant_retirements(Some(&r1), Some(&r2))
        .unwrap()
        .unwrap();
    assert_eq!(
        merged_r.rows[0].get("principal_id"),
        Some(&str_val("p-local"))
    );
}

#[test]
fn security_incidents_reject_a_future_clock_and_are_capped() {
    let build_incident = |obj_id: &str, detected: &str, last: &str| -> BackupRow {
        let id = derive_security_incident_id(
            None,
            "equivocation",
            "sync",
            "document",
            Some(obj_id),
            Some("org-1"),
            "{}",
        );
        make_row(vec![
            ("id", str_val(&id)),
            ("trust_domain", BackupSqlValue::Null),
            ("code", str_val("equivocation")),
            ("operation", str_val("sync")),
            ("object_kind", str_val("document")),
            ("object_id", str_val(obj_id)),
            ("organization_id", str_val("org-1")),
            ("evidence_hashes", str_val("{}")),
            ("detected_at", str_val(detected)),
            ("last_detected_at", str_val(last)),
            ("occurrence_count", num_val(1.0)),
        ])
    };
    let future_row = build_incident("d1", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
    let future_table = make_table("security_incidents", vec![future_row]);
    assert!(merge_security_incidents(None, Some(&future_table), 1_770_000_000_000.0).is_err());

    // Retention cap: 1,005 incidents capped to 1,000 per domain.
    let many: Vec<BackupRow> = (0..1_005)
        .map(|i| {
            build_incident(
                &format!("d-{i}"),
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
            )
        })
        .collect();
    let kept =
        retain_security_incident_rows(&many, &tearleads_core::canonical::StringSet::new()).unwrap();
    assert_eq!(kept.len(), 1_000);
}
