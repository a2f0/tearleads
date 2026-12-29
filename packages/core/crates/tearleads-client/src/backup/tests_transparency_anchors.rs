#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::transparency::UnwitnessedCheckpointQueue;

use super::BackupError;
use super::anchors_transparency::merge_transparency_log_pins;
use super::table::{BackupRow, BackupSqlValue, BackupTable};
use super::tests_anchors::{make_row, make_table, str_val};
use crate::repos::transparency_pin_codec::encode_unwitnessed_checkpoint_queue_json;
use crate::repos::transparency_pins::tests::test_signed_checkpoint;

const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
const UPDATED_AT: &str = "2026-12-29T12:00:00.000Z";
const COLS: &[&str] = &[
    "log_id",
    "latest_seen_checkpoint_json",
    "latest_witnessed_checkpoint_json",
    "unwitnessed_checkpoints_json",
    "updated_at",
];

fn checkpoint_json(
    log_id: &str,
    tree_size: u64,
    root_byte: u8,
    map_byte: Option<u8>,
    witness_ts: Option<u64>,
) -> String {
    test_signed_checkpoint(
        log_id, tree_size, root_byte, map_byte, UPDATED_AT, witness_ts,
    )
    .to_canonical_json()
    .unwrap()
}

fn pin_row(
    log_id: &str,
    seen: &str,
    witnessed: Option<&str>,
    queue_entries: &[(u64, u64)],
) -> BackupRow {
    let mut queue = UnwitnessedCheckpointQueue::new();
    for &(size, ts) in queue_entries {
        queue.record(size, 0, ts);
    }
    let queue_json = encode_unwitnessed_checkpoint_queue_json(&queue).unwrap();
    make_row(vec![
        ("log_id", str_val(log_id)),
        ("latest_seen_checkpoint_json", str_val(seen)),
        (
            "latest_witnessed_checkpoint_json",
            witnessed.map_or(BackupSqlValue::Null, str_val),
        ),
        ("unwitnessed_checkpoints_json", str_val(&queue_json)),
        ("updated_at", str_val(UPDATED_AT)),
    ])
}

fn pin_table(rows: Vec<BackupRow>) -> BackupTable {
    make_table("transparency_log_pins", COLS, rows)
}

#[test]
fn merge_keeps_own_pins_and_does_not_regress_or_adopt_unverified_backup_rows() {
    let seen12 = checkpoint_json(LOG_ID, 12, 0x12, None, None);
    let wit10 = checkpoint_json(LOG_ID, 10, 0x10, None, Some(1_000));
    let cur_row = pin_row(LOG_ID, &seen12, Some(&wit10), &[(12, 1_050)]);
    let current = pin_table(vec![cur_row.clone()]);

    let from_absent = merge_transparency_log_pins(Some(&current), None)
        .unwrap()
        .unwrap();
    assert_eq!(from_absent.rows, vec![cur_row.clone()]);

    let seen8 = checkpoint_json(LOG_ID, 8, 0x08, None, None);
    let wit6 = checkpoint_json(LOG_ID, 6, 0x06, None, Some(800));
    let older = pin_table(vec![pin_row(LOG_ID, &seen8, Some(&wit6), &[(8, 850)])]);
    assert_eq!(
        merge_transparency_log_pins(Some(&current), Some(&older))
            .unwrap()
            .unwrap()
            .rows,
        vec![cur_row.clone()]
    );

    let seen50 = checkpoint_json(LOG_ID, 50, 0x50, None, None);
    let shard_id = "transparency.tearleads.com/v1/prod/shards/org-abc";
    let shard_seen = checkpoint_json(shard_id, 5, 0x05, None, None);
    let ahead = pin_table(vec![
        pin_row(LOG_ID, &seen50, Some(&wit10), &[(50, 2_000)]),
        pin_row(shard_id, &shard_seen, None, &[(5, 2_000)]),
    ]);
    assert_eq!(
        merge_transparency_log_pins(Some(&current), Some(&ahead))
            .unwrap()
            .unwrap()
            .rows,
        vec![cur_row]
    );

    let fresh = merge_transparency_log_pins(None, Some(&ahead))
        .unwrap()
        .unwrap();
    assert_eq!(fresh.rows, []);
}

#[test]
fn merge_refuses_equal_size_log_root_and_map_root_equivocation_across_all_pairs() {
    let seen12 = checkpoint_json(LOG_ID, 12, 0x12, Some(0xa2), None);
    let wit10 = checkpoint_json(LOG_ID, 10, 0x10, Some(0xa0), Some(1_000));
    let current = pin_table(vec![pin_row(LOG_ID, &seen12, Some(&wit10), &[(12, 1_050)])]);

    let seen12_fork_log = checkpoint_json(LOG_ID, 12, 0x99, Some(0xa2), None);
    let seen12_fork_map = checkpoint_json(LOG_ID, 12, 0x12, Some(0xff), None);
    let seen20 = checkpoint_json(LOG_ID, 20, 0x20, Some(0xb0), None);
    let wit12_fork = checkpoint_json(LOG_ID, 12, 0x12, None, Some(1_200));
    let seen10_fork = checkpoint_json(LOG_ID, 10, 0xee, Some(0xa0), None);

    for conflicting_row in [
        pin_row(LOG_ID, &seen12_fork_log, Some(&wit10), &[(12, 1_050)]),
        pin_row(LOG_ID, &seen12_fork_map, Some(&wit10), &[(12, 1_050)]),
        pin_row(LOG_ID, &seen20, Some(&wit12_fork), &[(20, 1_300)]),
        pin_row(LOG_ID, &seen10_fork, None, &[(10, 1_000)]),
    ] {
        let err =
            merge_transparency_log_pins(Some(&current), Some(&pin_table(vec![conflicting_row])))
                .unwrap_err();
        assert_eq!(
            err,
            BackupError::Invalid("Backup conflicts with a transparency log pin".to_owned())
        );
    }
}

#[test]
fn merge_refuses_malformed_backup_rows_and_invariant_violations() {
    let seen10 = checkpoint_json(LOG_ID, 10, 0x10, None, None);
    let wit12 = checkpoint_json(LOG_ID, 12, 0x12, None, Some(1_000));
    let other_log = checkpoint_json(
        "transparency.tearleads.com/v1/staging",
        10,
        0x10,
        None,
        None,
    );

    for bad_row in [
        pin_row(LOG_ID, &seen10, Some(&wit12), &[]),
        pin_row(LOG_ID, &other_log, None, &[(10, 1_000)]),
        pin_row(LOG_ID, &seen10, None, &[]),
        pin_row(LOG_ID, &seen10, None, &[(9, 1_000)]),
        pin_row(LOG_ID, &seen10, None, &[(11, 1_000)]),
        make_row(vec![
            ("log_id", str_val(LOG_ID)),
            ("latest_seen_checkpoint_json", str_val(&seen10)),
            ("latest_witnessed_checkpoint_json", BackupSqlValue::Null),
            (
                "unwitnessed_checkpoints_json",
                str_val(r#"[{"firstSeenUnixSeconds":1000,"treeSize":10}]"#),
            ),
            ("updated_at", str_val("2026-12-29 12:00:00")),
        ]),
        make_row(vec![
            ("log_id", str_val(LOG_ID)),
            ("latest_seen_checkpoint_json", str_val(&seen10)),
            (
                "latest_witnessed_checkpoint_json",
                BackupSqlValue::Number(1.0),
            ),
            (
                "unwitnessed_checkpoints_json",
                str_val(r#"[{"firstSeenUnixSeconds":1000,"treeSize":10}]"#),
            ),
            ("updated_at", str_val(UPDATED_AT)),
        ]),
    ] {
        assert!(merge_transparency_log_pins(None, Some(&pin_table(vec![bad_row]))).is_err());
    }
}
