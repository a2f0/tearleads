//! Security-anchor restore merge for `transparency_log_pins` (`#3771`).
//!
//! Follows the verified-checkpoint invariant in `TerminalAnchors.md`:
//! - This device keeps its own verified transparency log pins unchanged across
//!   restore (never regressing to an older backup and never adopting
//!   unverified backup-ahead or backup-only rows without a pinned trust
//!   manifest and online consistency proof).
//! - Every row in both `current` and `restored` is strictly validated for
//!   canonical JSON, `logId` binding, `witnessed <= seen`, and bounded
//!   `unwitnessed_checkpoints` invariants.
//! - Any equal-`treeSize` conflict on `logRoot` or `mapRoot` across any pair
//!   of `(current.seen, current.witnessed)` vs `(restored.seen, restored.witnessed)`
//!   for the same `log_id` refuses the entire restore before any write occurs.

use tearleads_core::transparency::{
    C2spCheckpointNote, SignedTransparencyCheckpoint, check_checkpoint_pair_equivocation,
};

use super::BackupError;
use super::anchor_table::AnchorTable;
use super::table::{BackupRow, BackupSqlValue, BackupTable, finish_backup_table};
use crate::repos::transparency_pin_codec::{
    parse_canonical_checkpoint_json, parse_unwitnessed_checkpoint_queue_json,
    validate_transparency_log_pin_fields,
};

const PINS: AnchorTable = AnchorTable {
    name: "transparency_log_pins",
    label: "Transparency log pin",
    columns: &[
        "log_id",
        "latest_seen_checkpoint_json",
        "latest_witnessed_checkpoint_json",
        "unwitnessed_checkpoints_json",
        "updated_at",
    ],
    key: &["log_id"],
    validate: |row| parse_and_validate_row(row).map(drop),
};

struct ParsedPinNotes {
    seen: C2spCheckpointNote,
    witnessed: Option<C2spCheckpointNote>,
}

fn read_optional_checkpoint_json(row: &BackupRow) -> Result<Option<&str>, BackupError> {
    match row.get("latest_witnessed_checkpoint_json") {
        None | Some(BackupSqlValue::Null) => Ok(None),
        Some(BackupSqlValue::String(text)) if !text.trim().is_empty() => Ok(Some(text.as_str())),
        _ => Err(PINS.invalid_value("latest_witnessed_checkpoint_json")),
    }
}

#[inline(never)]
fn parse_and_validate_row(row: &BackupRow) -> Result<ParsedPinNotes, BackupError> {
    let log_id = PINS.text(row, "log_id")?;
    let seen_json = PINS.text(row, "latest_seen_checkpoint_json")?;
    let witnessed_json = read_optional_checkpoint_json(row)?;
    let queue_json = PINS.text(row, "unwitnessed_checkpoints_json")?;
    let updated_at = PINS.text(row, "updated_at")?;

    let seen: SignedTransparencyCheckpoint =
        parse_canonical_checkpoint_json(seen_json).map_err(BackupError::invalid)?;
    let witnessed: Option<SignedTransparencyCheckpoint> = witnessed_json
        .map(parse_canonical_checkpoint_json)
        .transpose()
        .map_err(BackupError::invalid)?;
    let queue =
        parse_unwitnessed_checkpoint_queue_json(queue_json).map_err(BackupError::invalid)?;

    let (seen_note, witnessed_note) =
        validate_transparency_log_pin_fields(log_id, &seen, witnessed.as_ref(), &queue, updated_at)
            .map_err(BackupError::invalid)?;

    Ok(ParsedPinNotes {
        seen: seen_note,
        witnessed: witnessed_note,
    })
}

fn check_pair(a: &C2spCheckpointNote, b: &C2spCheckpointNote) -> Result<(), BackupError> {
    if check_checkpoint_pair_equivocation(a, b).is_err() {
        return Err(BackupError::invalid(
            "Backup conflicts with a transparency log pin",
        ));
    }
    Ok(())
}

fn check_row_pair_equivocation(
    current: &ParsedPinNotes,
    restored: &ParsedPinNotes,
) -> Result<(), BackupError> {
    check_pair(&current.seen, &restored.seen)?;
    if let Some(res_wit) = &restored.witnessed {
        check_pair(&current.seen, res_wit)?;
    }
    if let Some(cur_wit) = &current.witnessed {
        check_pair(cur_wit, &restored.seen)?;
        if let Some(res_wit) = &restored.witnessed {
            check_pair(cur_wit, res_wit)?;
        }
    }
    Ok(())
}

/// Validates and reconciles `transparency_log_pins` across a `.tbu` v19 backup
/// restore.
///
/// Local verified pins are preserved unchanged; any equal-`treeSize` conflict
/// on `logRoot` or `mapRoot` between local and backup rows refuses the restore.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed columns/rows, invariant
/// violations, or equal-`treeSize` checkpoint equivocation.
pub fn merge_transparency_log_pins(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let own = PINS.rows(current)?;
    for (key, restored_row) in PINS.rows(restored)?.into_entries() {
        let Some(current_row) = own.get(&key) else {
            continue;
        };
        let current_notes = parse_and_validate_row(current_row)?;
        let restored_notes = parse_and_validate_row(&restored_row)?;
        check_row_pair_equivocation(&current_notes, &restored_notes)?;
    }

    Ok(current
        .or(restored)
        .map(|template| finish_backup_table(template, own.into_rows())))
}
