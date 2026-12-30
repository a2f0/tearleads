//! For every table of the local database: whether a restore takes the rows of the
//! file, keeps those of this device, or leaves none.
#![allow(clippy::unwrap_used, clippy::panic)]

use tearleads_client::backup::table::is_security_anchor_table_name;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::schema::{TableKind, all_tables};
use tearleads_sqlite::NativeSqliteConnection;

use super::super::database::{exec_plain, read_backup_database};
use super::super::prepared_file::PreparedFile;
use super::{KEPT_BY_A_RESTORE, is_device_local_table_name};
use crate::test_support::{TempTestDir, open_chacha_db};

/// The tables whose rows a restore takes from the file. Before a table is added here,
/// ask what a row in it can do that somebody else has written: nothing in the engine
/// may take it as checked.
///
/// The security anchors are in no list. A restore merges them, and what is on this
/// device wins.
const TAKEN_FROM_THE_FILE: &[&str] = &[
    // The user's documents and folders, which are what a backup is for. A folder or a
    // document of the server is verified again before anything is encrypted for it.
    // Verified provenance ledgers (`blob_verified_attribution`,
    // `container_verified_attribution`, `document_verified_attribution`) are display-only
    // and never used for key wrapping or authorization.
    "blob_verified_attribution",
    "contact_projection",
    "container_verified_attribution",
    "containers",
    "document_attachment_blob_projection",
    "document_avatar_projection",
    "document_calendar_index",
    "document_calendar_items",
    "document_container_projection",
    "document_history_checkpoints",
    "document_history_updates",
    "document_loro_isolation",
    "document_loro_windows",
    "document_peer_preemptions",
    "document_projection",
    "document_projection_text",
    "document_recorded_attachment_slots",
    // Paired 1:1 with `document_history_*` / `document_sync_progress` / `document_void_updates`:
    // never used for key wrapping or authorization, and independently re-verifiable via `verifyHistory`.
    "document_verified_attribution",
    "document_void_updates",
    "documents",
    "dormant_container_metadata",
    // Work that waits to be sent. Nothing in it is signed: this device signs it when it
    // goes out. So a restore drops the moves and links, and checks the rest: see
    // `waiting_moves.rs` and `waiting_work.rs`.
    "document_pending_attachments",
    "document_typed_places",
    "local_intents",
    // What the server said, unsigned. The page shows it until it is read again.
    "container_role_claims",
    "organization_data_usage_snapshots",
    "organization_presentation_denials",
    // What the sync asks for next, and what it hides. A wrong row costs a read, or hides
    // something until the synced state is built again. How far a document was read comes
    // from the file with its content: they fit only each other.
    "container_document_tombstone_holds",
    "container_hydration_tombstones",
    "container_metadata_revalidations",
    "container_restorations",
    // Without the marks of the listings, see `the_server_lists_everything_after_a_restore`.
    "container_sync_watermarks",
    "document_lane_revalidations",
    "document_listing_revalidations",
    "document_sync_progress",
    "dormant_metadata_sweep_requests",
    "organization_sync_pauses",
    "organization_sync_resume_resets",
    "refuted_container_roles",
    // Made from the rows above.
    "container_search_content",
    "document_search_content",
    // Checked against the steps that this version knows.
    "local_schema_migrations",
];

/// Regular tables whose existing device rows are merged with the restored file's
/// rows so restoring an older backup never drops valid proofs or replay fences.
const MERGED_BY_A_RESTORE: &[&str] = &[
    // Self-verifying ML-DSA-87 epoch-1 personal-root creation proof; every reader
    // re-verifies the signature against the active user's own root signing key.
    "personal_root_proofs",
    // Replay fences for replaced organizations and re-homed folders; merged so an
    // older backup never revives a personal root this device already replaced.
    "superseded_container_bindings",
];

/// The tables that a restore reads from the file, and then empties.
const READ_AND_EMPTIED: &[&str] = &[
    // The folders of the moves that it drops, to show the notes where they were.
    "document_intent_link_targets",
];

/// A value for `column` that a restore can read.
fn value_for(column: &str, kind: &str, whose: &str) -> SqlValue {
    let text = match column {
        "sync_failure_code" => return SqlValue::Null,
        "authority_kind" => "direct".to_owned(),
        "object_kind" => "container".to_owned(),
        "event_type" => "attachment.bind".to_owned(),
        // Of the work in `local_intents`, only what is new stays.
        "lane" => "container.create".to_owned(),
        json if json.ends_with("_json") => "[]".to_owned(),
        _ => whose.to_owned(),
    };
    if kind.eq_ignore_ascii_case("TEXT") {
        SqlValue::Text(text)
    } else {
        SqlValue::Integer(1)
    }
}

/// Puts one row into `table` whose names are all `whose`.
fn put_row(db: &mut NativeSqliteConnection, table: &str, whose: &str) {
    let info = exec_plain(db, &format!("PRAGMA table_info(\"{table}\")")).unwrap();
    let text = |row: &tearleads_client::ports::SqlRow, name: &str| match row.columns.get(name) {
        Some(SqlValue::Text(text)) => text.clone(),
        other => panic!("{table}.{name}: {other:?}"),
    };
    let columns: Vec<String> = info.rows.iter().map(|row| text(row, "name")).collect();
    let bindings = info.rows.iter().zip(&columns);
    let bindings = bindings.map(|(row, column)| value_for(column, &text(row, "type"), whose));
    let marks = vec!["?"; columns.len()].join(", ");
    let sql = format!(
        "INSERT INTO \"{table}\" (\"{}\") VALUES ({marks})",
        columns.join("\", \"")
    );
    let bindings = bindings.collect();
    let put = db.exec(&SqlQuery { sql, bindings });
    assert!(put.is_ok(), "{table}: {put:?}");
}

/// Whose rows are in `table`.
fn owners(db: &mut NativeSqliteConnection, table: &str) -> Vec<&'static str> {
    let rows = exec_plain(db, &format!("SELECT * FROM \"{table}\"")).unwrap();
    let has = |whose: &str| {
        let mut values = rows.rows.iter().flat_map(|row| row.columns.values());
        values.any(|value| *value == SqlValue::Text(whose.to_owned()))
    };
    ["device", "file"]
        .into_iter()
        .filter(|it| has(it))
        .collect()
}

/// A table that is new and in neither list fails here.
#[test]
fn a_restore_takes_from_the_file_only_what_no_reader_takes_as_checked() {
    let dir = TempTestDir::new("backup-tables");
    let mut device = open_chacha_db(&dir, "device.db", 0x71);
    let mut elsewhere = open_chacha_db(&dir, "elsewhere.db", 0x72);
    let tables: Vec<&str> = all_tables()
        .into_iter()
        .filter(|it| it.kind == TableKind::Table && !is_security_anchor_table_name(it.name))
        .map(|it| it.name)
        .collect();
    for name in TAKEN_FROM_THE_FILE.iter().chain(MERGED_BY_A_RESTORE) {
        assert!(tables.contains(name), "{name} is no table");
    }
    for name in &tables {
        if *name != "local_schema_migrations" {
            put_row(&mut device, name, "device");
            put_row(&mut elsewhere, name, "file");
        }
    }

    let file = PreparedFile::of(&mut elsewhere);
    // The backup holds the file of the attachment as well.
    let _ = file.restore_with_files(&mut device, &["file"]).unwrap();
    for name in &tables {
        let expected: &[&str] = if *name == "local_schema_migrations" {
            &[]
        } else if TAKEN_FROM_THE_FILE.contains(name) {
            &["file"]
        } else if MERGED_BY_A_RESTORE.contains(name) {
            &["device", "file"]
        } else if KEPT_BY_A_RESTORE.contains(name) {
            &["device"]
        } else {
            // A new table without a place in the lists is not device-local.
            let is_named = is_device_local_table_name(name) || READ_AND_EMPTIED.contains(name);
            assert!(is_named, "{name} is in no list");
            &[]
        };
        assert_eq!(owners(&mut device, name), expected, "{name}");
    }
}

/// A mark in the file would keep the server from sending the places that it has, and the
/// device would show those of the file for good.
#[test]
fn the_server_lists_everything_after_a_restore() {
    let dir = TempTestDir::new("backup-marks");
    let mut device = open_chacha_db(&dir, "device.db", 0x71);
    let mut elsewhere = open_chacha_db(&dir, "elsewhere.db", 0x72);
    let lanes = [
        ContainerSyncLane::Parent(None),
        ContainerSyncLane::Parent(Some("folder".to_owned())),
        ContainerSyncLane::Documents("folder".to_owned()),
    ];
    for db in [&mut device, &mut elsewhere] {
        for lane in &lanes {
            let (kind, id) = lane.to_key_parts();
            let mark = format!(
                "INSERT INTO container_sync_watermarks VALUES ('{kind}','{id}','now','last',2,'now','now')"
            );
            let _ = exec_plain(db, &mark).unwrap();
            assert!(get_container_sync_watermark(db, lane).unwrap().is_some());
        }
    }
    let file = PreparedFile::of(&mut elsewhere);
    file.restore_onto(&mut device).unwrap();
    for lane in &lanes {
        assert_eq!(
            get_container_sync_watermark(&mut device, lane).unwrap(),
            None
        );
    }
}

#[test]
fn an_export_leaves_out_the_tables_that_a_restore_ignores() {
    let dir = TempTestDir::new("backup-tables-exported");
    let mut device = open_chacha_db(&dir, "device.db", 0x71);
    let exported = read_backup_database(&mut device).unwrap().tables;
    let left_out = |name: &str| !exported.iter().any(|it| it.name == name);
    for table in all_tables() {
        let is_local = is_device_local_table_name(table.name);
        if table.kind == TableKind::Table {
            assert_eq!(left_out(table.name), is_local, "{}", table.name);
        }
    }
}

#[test]
fn tbu_v19_backup_and_restore_roundtrips_document_verified_attribution() {
    use tearleads_client::repos::document_attribution::{
        AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
        TransparencyProofCoords, list_document_verified_attribution,
        record_document_verified_attribution,
    };

    let dir = TempTestDir::new("backup-attribution-roundtrip");
    let mut source = open_chacha_db(&dir, "source.db", 0x73);
    let mut target = open_chacha_db(&dir, "target.db", 0x74);

    let coords = TransparencyProofCoords {
        log_id: Some("global-log-v1".to_owned()),
        tree_size: Some(128),
        leaf_index: Some(9),
    };
    let updates = vec![
        IncomingAttributionUpdate {
            update_id: "u-verified-1".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice-1".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T00:00:00.000Z".to_owned(),
            server_created_at: "2026-04-10T00:00:01.000Z".to_owned(),
            transparency: coords.clone(),
            spans: vec![IncomingAttributionSpan::plain("42".to_owned(), 0, 5)],
        },
        IncomingAttributionUpdate {
            update_id: "u-local-2".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice-1".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::LocalUncommitted,
            signed_at: String::new(),
            server_created_at: String::new(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan::plain("42".to_owned(), 5, 8)],
        },
    ];
    let _ =
        record_document_verified_attribution(&mut source, "documents", "loc-1", &updates).unwrap();

    let archive = PreparedFile::of(&mut source);
    archive.restore_onto(&mut target).unwrap();

    let restored = list_document_verified_attribution(&mut target, "documents", "loc-1").unwrap();
    assert_eq!(restored.len(), 2);
    assert_eq!(restored[0].update_id, "u-verified-1");
    assert_eq!(restored[0].authority_kind, AttributionAuthorityKind::Direct);
    assert_eq!(restored[0].transparency, coords);
    assert_eq!(restored[1].update_id, "u-local-2");
    assert_eq!(
        restored[1].authority_kind,
        AttributionAuthorityKind::LocalUncommitted
    );
    assert_eq!(restored[1].transparency, TransparencyProofCoords::default());
}

fn make_backup_transparency_cp(
    log_id: &str,
    size: u64,
    root: u8,
    map: Option<u8>,
    wit_ts: Option<u64>,
) -> tearleads_core::transparency::SignedTransparencyCheckpoint {
    use tearleads_core::encode_lower_hex;
    use tearleads_core::hash::sha256_bytes;
    use tearleads_core::pqc::ml_dsa87_keygen;
    use tearleads_core::transparency::{
        UnsignedTransparencyCheckpoint, sign_transparency_checkpoint,
        sign_witness_cosignature_ed25519,
    };

    let (pk, sk) = ml_dsa87_keygen(&[0x81u8; 32]).unwrap();
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: log_id.to_owned(),
        tree_size: size,
        log_root: encode_lower_hex(&[root; 32]),
        map_root: map.map(|b| encode_lower_hex(&[b; 32])),
        issued_at: "2026-12-29T12:00:00.000Z".to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(&pk)),
    };
    let note = unsigned.to_c2sp_note_body().unwrap();
    let mut signed = sign_transparency_checkpoint(unsigned, &sk, &[], true, None).unwrap();
    if let Some(ts) = wit_ts {
        signed.witness_cosignatures.push(
            sign_witness_cosignature_ed25519("w1.tearleads.com/v1", &[0x82u8; 32], &note, ts)
                .unwrap(),
        );
    }
    signed
}

fn seed_transparency_pin(
    db: &mut NativeSqliteConnection,
    seen: &tearleads_core::transparency::SignedTransparencyCheckpoint,
    witnessed: Option<&tearleads_core::transparency::SignedTransparencyCheckpoint>,
    now_unix_seconds: u64,
) -> tearleads_client::repos::transparency_pins::TransparencyLogPin {
    use tearleads_client::repos::transparency_pins::{
        ExpectedTransparencyPin, TransparencyLogPinAdvance, VerifiedCandidateWitnessed,
        advance_transparency_log_pin_cas,
    };
    use tearleads_core::transparency::{
        PinnedWitnessKey, WitnessCosignatureAlgorithm, ed25519_public_key_from_seed,
        verify_witness_quorum,
    };
    let pinned = [PinnedWitnessKey {
        witness_id: "w1.tearleads.com/v1".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(&[0x82u8; 32]).to_vec(),
    }];
    let quorum = witnessed.map(|cp| {
        let note = cp.unsigned.to_c2sp_note_body().unwrap();
        verify_witness_quorum(
            &note,
            &cp.witness_cosignatures,
            &pinned,
            1,
            now_unix_seconds,
        )
        .unwrap()
    });
    let candidate_witnessed = match (witnessed, quorum.as_ref()) {
        (Some(checkpoint), Some(quorum)) => Some(VerifiedCandidateWitnessed { checkpoint, quorum }),
        _ => None,
    };
    advance_transparency_log_pin_cas(
        db,
        &TransparencyLogPinAdvance {
            expected: &ExpectedTransparencyPin::default(),
            candidate_seen: seen,
            candidate_witnessed,
            now_unix_seconds,
            updated_at: "2026-12-29T12:00:00.000Z",
        },
    )
    .unwrap()
}

#[test]
fn tbu_v19_backup_and_restore_preserves_local_transparency_pins_and_refuses_equivocation() {
    use tearleads_client::repos::transparency_pins::{
        get_transparency_log_pin, list_transparency_log_pins,
    };

    const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
    const SHARD_ID: &str = "transparency.tearleads.com/v1/prod/shards/backup-only";

    let dir = TempTestDir::new("backup-transparency-pins");
    let mut device = open_chacha_db(&dir, "device.db", 0x75);
    let mut older_src = open_chacha_db(&dir, "older.db", 0x76);
    let mut ahead_src = open_chacha_db(&dir, "ahead.db", 0x77);
    let mut fork_src = open_chacha_db(&dir, "fork.db", 0x78);

    let dev_seen12 = make_backup_transparency_cp(LOG_ID, 12, 0x12, Some(0xa2), None);
    let dev_wit10 = make_backup_transparency_cp(LOG_ID, 10, 0x10, Some(0xa0), Some(1_000));
    let dev_pin = seed_transparency_pin(&mut device, &dev_seen12, Some(&dev_wit10), 1_050);

    // 1. Older backup (seen=8) must not regress local pin (seen=12).
    let old_seen8 = make_backup_transparency_cp(LOG_ID, 8, 0x08, Some(0xa8), Some(800));
    let _ = seed_transparency_pin(&mut older_src, &old_seen8, Some(&old_seen8), 800);
    PreparedFile::of(&mut older_src)
        .restore_onto(&mut device)
        .unwrap();
    assert_eq!(
        get_transparency_log_pin(&mut device, LOG_ID).unwrap(),
        Some(dev_pin.clone())
    );

    // 2. Backup-ahead (seen=25) + backup-only shard must not overwrite or inject unverified pins.
    let ahead_seen25 = make_backup_transparency_cp(LOG_ID, 25, 0x25, Some(0xb5), Some(2_000));
    let shard_seen5 = make_backup_transparency_cp(SHARD_ID, 5, 0x05, None, Some(2_000));
    let _ = seed_transparency_pin(&mut ahead_src, &ahead_seen25, Some(&ahead_seen25), 2_000);
    let _ = seed_transparency_pin(&mut ahead_src, &shard_seen5, Some(&shard_seen5), 2_000);
    PreparedFile::of(&mut ahead_src)
        .restore_onto(&mut device)
        .unwrap();
    assert_eq!(
        list_transparency_log_pins(&mut device).unwrap(),
        vec![dev_pin.clone()]
    );

    // 3. Equal-size mapRoot fork in backup refuses restore before altering local pins.
    let fork_seen12 = make_backup_transparency_cp(LOG_ID, 12, 0x12, Some(0xff), None);
    let _ = seed_transparency_pin(&mut fork_src, &fork_seen12, Some(&dev_wit10), 1_050);
    assert!(
        PreparedFile::of(&mut fork_src)
            .restore_onto(&mut device)
            .is_err()
    );
    assert_eq!(
        get_transparency_log_pin(&mut device, LOG_ID).unwrap(),
        Some(dev_pin)
    );
}
