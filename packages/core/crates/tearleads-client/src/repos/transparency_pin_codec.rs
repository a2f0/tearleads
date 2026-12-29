//! Pure canonical JSON codecs and structural invariants for
//! `transparency_log_pins` (`#3771`).
//!
//! Shared between the SQLite repository (`repos::transparency_pins`), the CAS
//! transition state machine (`repos::transparency_pin_decisions`), and `.tbu`
//! v19 security-anchor backup merge (`backup::anchors_transparency`).

use std::collections::BTreeSet;

use tearleads_core::keying::is_canonical_signed_at;
use tearleads_core::transparency::{
    C2spCheckpointNote, MAX_TRANSPARENCY_SAFE_INT, SignedTransparencyCheckpoint,
    UnwitnessedCheckpointQueue, check_checkpoint_pair_equivocation,
    parse_canonical_signed_transparency_checkpoint, validate_c2sp_origin,
};

/// Strictly parses a canonical JSON `SignedTransparencyCheckpoint`.
#[inline(never)]
pub(crate) fn parse_canonical_checkpoint_json(
    json: &str,
) -> Result<SignedTransparencyCheckpoint, &'static str> {
    parse_canonical_signed_transparency_checkpoint(json)
        .map_err(|_| "invalid transparency checkpoint JSON")
}

/// Strictly parses a canonical JSON `unwitnessed_checkpoints_json` array into
/// an [`UnwitnessedCheckpointQueue`].
#[inline(never)]
pub(crate) fn parse_unwitnessed_checkpoint_queue_json(
    json: &str,
) -> Result<UnwitnessedCheckpointQueue, &'static str> {
    UnwitnessedCheckpointQueue::from_canonical_json(json)
        .map_err(|_| "invalid unwitnessed_checkpoints_json")
}

/// Encodes an [`UnwitnessedCheckpointQueue`] as canonical JSON.
#[inline(never)]
pub(crate) fn encode_unwitnessed_checkpoint_queue_json(
    queue: &UnwitnessedCheckpointQueue,
) -> Result<String, &'static str> {
    queue
        .to_canonical_json()
        .map_err(|_| "failed to encode unwitnessed checkpoint queue")
}

/// Validates checkpoint-only syntactic and binding invariants (`log_id`,
/// `updated_at`, `seen`, and optional `witnessed` with non-empty unique witness
/// cosignatures) without checking `witnessed.treeSize <= seen.treeSize`,
/// equal-size root equivocation, or an unwitnessed suffix queue.
#[inline(never)]
pub(crate) fn validate_transparency_pin_checkpoint_shapes(
    log_id: &str,
    seen: &SignedTransparencyCheckpoint,
    witnessed: Option<&SignedTransparencyCheckpoint>,
    updated_at: &str,
) -> Result<(C2spCheckpointNote, Option<C2spCheckpointNote>), &'static str> {
    validate_c2sp_origin(log_id).map_err(|_| "invalid transparency log pin")?;
    if !is_canonical_signed_at(updated_at) {
        return Err("invalid transparency log pin");
    }
    let seen_note = seen
        .unsigned
        .validate()
        .map_err(|_| "invalid transparency log pin")?;
    if seen.unsigned.log_id != log_id {
        return Err("invalid transparency log pin");
    }
    let witnessed_note = match witnessed {
        Some(wit) => {
            let wit_note = wit
                .unsigned
                .validate()
                .map_err(|_| "invalid transparency log pin")?;
            if wit.unsigned.log_id != log_id || wit.witness_cosignatures.is_empty() {
                return Err("invalid transparency log pin");
            }
            let mut seen_witness_ids = BTreeSet::new();
            for cosig in &wit.witness_cosignatures {
                if !seen_witness_ids.insert(cosig.witness_id.as_str()) {
                    return Err("invalid transparency log pin");
                }
            }
            Some(wit_note)
        }
        None => None,
    };
    Ok((seen_note, witnessed_note))
}

/// Validates all cross-field invariants on a persisted or backup
/// `transparency_log_pins` record, including equal-size root consistency and
/// unwitnessed queue completeness:
/// - when `seen.treeSize > witnessed_floor`, every entry lies in
///   `(witnessed_floor, seen.treeSize]` AND the tail entry equals
///   `seen.treeSize`;
/// - when `seen.treeSize == witnessed_floor`, the queue MUST be empty.
#[inline(never)]
pub(crate) fn validate_transparency_log_pin_fields(
    log_id: &str,
    seen: &SignedTransparencyCheckpoint,
    witnessed: Option<&SignedTransparencyCheckpoint>,
    queue: &UnwitnessedCheckpointQueue,
    updated_at: &str,
) -> Result<(C2spCheckpointNote, Option<C2spCheckpointNote>), &'static str> {
    let (seen_note, witnessed_note) =
        validate_transparency_pin_checkpoint_shapes(log_id, seen, witnessed, updated_at)?;
    if let Some(wit_note) = witnessed_note.as_ref() {
        if wit_note.tree_size > seen_note.tree_size {
            return Err("invalid transparency log pin");
        }
        check_checkpoint_pair_equivocation(&seen_note, wit_note)
            .map_err(|_| "invalid transparency log pin")?;
    }
    let witnessed_floor = witnessed.map_or(0, |w| w.unsigned.tree_size);
    let entries = queue.entries();
    for entry in entries {
        if entry.tree_size > MAX_TRANSPARENCY_SAFE_INT
            || entry.first_seen_unix_seconds > MAX_TRANSPARENCY_SAFE_INT
            || entry.tree_size <= witnessed_floor
            || entry.tree_size > seen.unsigned.tree_size
        {
            return Err("invalid transparency log pin");
        }
    }
    if seen.unsigned.tree_size > witnessed_floor {
        if entries.last().map(|entry| entry.tree_size) != Some(seen.unsigned.tree_size) {
            return Err("invalid transparency log pin");
        }
    } else if !entries.is_empty() {
        return Err("invalid transparency log pin");
    }
    Ok((seen_note, witnessed_note))
}
