//! Durable per-`logId` transparency log pins (`transparency_log_pins`) over
//! [`StoragePort`].
//!
//! Persists the highest verified seen checkpoint, the highest verified
//! witness-cosigned checkpoint, and the bounded 64-entry unwitnessed suffix
//! queue with atomic dual-pin CAS, rollback refusal, and equal-`treeSize`
//! `(logRoot, mapRoot)` equivocation refusal.

use tearleads_core::canonical::sort_stable_by;
use tearleads_core::transparency::{
    MAX_WITNESS_COSIGNATURES, SignedTransparencyCheckpoint, UnwitnessedCheckpointQueue,
    WitnessCosignature,
};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::transparency_pin_codec::{
    encode_unwitnessed_checkpoint_queue_json, parse_canonical_checkpoint_json,
    parse_unwitnessed_checkpoint_queue_json, validate_transparency_log_pin_fields,
};
pub use super::transparency_pin_decisions::{
    ExpectedTransparencyPin, TransparencyCheckpointFingerprint, TransparencyPinAdvanceDecision,
    TransparencyPinKind, VerifiedCandidateWitnessed, decide_transparency_pin_advance,
};
use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text, run_in_savepoint};

const TABLE: &str = "transparency_log_pins";

/// Durable per-log anti-rollback and freshness pin stored in
/// `transparency_log_pins`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyLogPin {
    /// Schema-less C2SP log origin (`transparency.tearleads.com/v1/...`).
    pub log_id: String,
    /// Highest verified log-signed checkpoint observed on this device.
    pub latest_seen_checkpoint: SignedTransparencyCheckpoint,
    /// Highest verified witness-quorum checkpoint observed on this device.
    pub latest_witnessed_checkpoint: Option<SignedTransparencyCheckpoint>,
    /// Bounded ordered queue (cap 64) of unwitnessed `(treeSize, firstSeen)`
    /// observations strictly above `latest_witnessed_checkpoint`.
    pub unwitnessed_checkpoints: UnwitnessedCheckpointQueue,
    /// Canonical UTC ISO-8601 timestamp when this pin was last updated.
    pub updated_at: String,
}

/// Verified candidate checkpoints and CAS precondition for
/// [`advance_transparency_log_pin_cas`].
#[derive(Debug, Clone)]
pub struct TransparencyLogPinAdvance<'a> {
    /// Pin snapshot captured before the server round trip.
    pub expected: &'a ExpectedTransparencyPin,
    /// Newly verified `currentCheckpoint`.
    pub candidate_seen: &'a SignedTransparencyCheckpoint,
    /// Newly verified `witnessedCheckpoint` paired with its verified quorum, if any.
    pub candidate_witnessed: Option<VerifiedCandidateWitnessed<'a>>,
    /// Current local Unix time in seconds (for recording unwitnessed suffixes).
    pub now_unix_seconds: u64,
    /// Canonical UTC ISO-8601 timestamp written to `updated_at`.
    pub updated_at: &'a str,
}

fn decode_pin_row(row: &SqlRow) -> Result<TransparencyLogPin, RepoError> {
    let log_id = req_text(row, TABLE, "log_id")?;
    let seen_json = req_text(row, TABLE, "latest_seen_checkpoint_json")?;
    let witnessed_json = opt_text(row, TABLE, "latest_witnessed_checkpoint_json")?;
    let queue_json = req_text(row, TABLE, "unwitnessed_checkpoints_json")?;
    let updated_at = req_text(row, TABLE, "updated_at")?;

    let latest_seen_checkpoint = parse_canonical_checkpoint_json(&seen_json)
        .map_err(|err| RepoError::corrupt_row(TABLE, "latest_seen_checkpoint_json", err))?;
    let latest_witnessed_checkpoint = witnessed_json
        .as_deref()
        .map(parse_canonical_checkpoint_json)
        .transpose()
        .map_err(|err| RepoError::corrupt_row(TABLE, "latest_witnessed_checkpoint_json", err))?;
    let unwitnessed_checkpoints = parse_unwitnessed_checkpoint_queue_json(&queue_json)
        .map_err(|err| RepoError::corrupt_row(TABLE, "unwitnessed_checkpoints_json", err))?;

    let _ = validate_transparency_log_pin_fields(
        &log_id,
        &latest_seen_checkpoint,
        latest_witnessed_checkpoint.as_ref(),
        &unwitnessed_checkpoints,
        &updated_at,
    )
    .map_err(|err| RepoError::corrupt_row(TABLE, "log_id", err))?;

    Ok(TransparencyLogPin {
        log_id,
        latest_seen_checkpoint,
        latest_witnessed_checkpoint,
        unwitnessed_checkpoints,
        updated_at,
    })
}

/// Reads the durable pin for `log_id`, if present.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_transparency_log_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    log_id: &str,
) -> Result<Option<TransparencyLogPin>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT log_id, latest_seen_checkpoint_json, latest_witnessed_checkpoint_json,
                  unwitnessed_checkpoints_json, updated_at
           FROM "transparency_log_pins"
           WHERE log_id = ?1"#,
        vec![SqlValue::Text(log_id.to_owned())],
    )?;
    res.rows.first().map(decode_pin_row).transpose()
}

/// Lists all durable transparency log pins ordered canonically by `log_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_transparency_log_pins<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<TransparencyLogPin>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT log_id, latest_seen_checkpoint_json, latest_witnessed_checkpoint_json,
                  unwitnessed_checkpoints_json, updated_at
           FROM "transparency_log_pins"
           ORDER BY log_id ASC"#,
        Vec::new(),
    )?;
    res.rows.iter().map(decode_pin_row).collect()
}

/// Performs the CAS read, decision, and upsert for a single
/// `transparency_log_pins` row inside a caller-owned SQLite savepoint or
/// transaction (without opening a redundant nested savepoint).
///
/// # Errors
/// Returns the same typed [`RepoError`] variants as
/// [`advance_transparency_log_pin_cas`].
pub fn advance_transparency_log_pin_cas_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    advance: &TransparencyLogPinAdvance<'_>,
) -> Result<TransparencyLogPin, RepoError> {
    let log_id = &advance.candidate_seen.unsigned.log_id;
    let existing = get_transparency_log_pin(tx, log_id)?;
    match decide_transparency_pin_advance(
        existing.as_ref(),
        advance.expected,
        advance.candidate_seen,
        advance.candidate_witnessed,
        advance.now_unix_seconds,
        advance.updated_at,
    ) {
        TransparencyPinAdvanceDecision::InvalidInput(reason) => {
            Err(RepoError::InvalidInput(reason))
        }
        TransparencyPinAdvanceDecision::Equivocation { detail } => Err(
            RepoError::equivocation_detected(format!("transparency_log:{log_id}"), detail),
        ),
        TransparencyPinAdvanceDecision::Rollback {
            kind,
            stored_tree_size,
            candidate_tree_size,
        } => {
            let stored_i64 = i64::try_from(stored_tree_size).unwrap_or(i64::MAX);
            let cand_i64 = i64::try_from(candidate_tree_size).unwrap_or(i64::MAX);
            Err(RepoError::rollback_detected(
                format!("transparency_log:{log_id}:{}", kind.as_str()),
                stored_i64,
                cand_i64,
            ))
        }
        TransparencyPinAdvanceDecision::ConcurrentPinAdvance => Err(RepoError::Conflict(format!(
            "transparency log pin for {log_id} advanced concurrently; re-verify consistency against durable pin"
        ))),
        TransparencyPinAdvanceDecision::Commit(next_pin) => {
            write_transparency_log_pin_in_tx(tx, &next_pin)?;
            Ok(*next_pin)
        }
    }
}

fn write_transparency_log_pin_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    pin: &TransparencyLogPin,
) -> Result<(), RepoError> {
    let seen_json = pin
        .latest_seen_checkpoint
        .to_canonical_json()
        .map_err(|err| RepoError::InvalidInput(err.to_string()))?;
    let witnessed_json = pin
        .latest_witnessed_checkpoint
        .as_ref()
        .map(SignedTransparencyCheckpoint::to_canonical_json)
        .transpose()
        .map_err(|err| RepoError::InvalidInput(err.to_string()))?;
    let queue_json = encode_unwitnessed_checkpoint_queue_json(&pin.unwitnessed_checkpoints)
        .map_err(RepoError::invalid_input)?;

    let _ = exec_sql(
        tx,
        r#"INSERT INTO "transparency_log_pins"
             (log_id, latest_seen_checkpoint_json, latest_witnessed_checkpoint_json,
              unwitnessed_checkpoints_json, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (log_id) DO UPDATE SET
             latest_seen_checkpoint_json = excluded.latest_seen_checkpoint_json,
             latest_witnessed_checkpoint_json = excluded.latest_witnessed_checkpoint_json,
             unwitnessed_checkpoints_json = excluded.unwitnessed_checkpoints_json,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(pin.log_id.clone()),
            SqlValue::Text(seen_json),
            opt_text_bind(witnessed_json.as_deref()),
            SqlValue::Text(queue_json),
            SqlValue::Text(pin.updated_at.clone()),
        ],
    )?;
    Ok(())
}

fn merge_equal_witnessed_checkpoint(
    existing: &SignedTransparencyCheckpoint,
    verified: &SignedTransparencyCheckpoint,
) -> SignedTransparencyCheckpoint {
    if existing.unsigned.log_id != verified.unsigned.log_id
        || existing.unsigned.tree_size != verified.unsigned.tree_size
        || existing.unsigned.log_root != verified.unsigned.log_root
        || existing.unsigned.map_root != verified.unsigned.map_root
    {
        return existing.clone();
    }
    let mut by_witness: Vec<(&str, &WitnessCosignature)> = Vec::new();
    for cosig in existing
        .witness_cosignatures
        .iter()
        .chain(verified.witness_cosignatures.iter())
    {
        if let Some((_, cur)) = by_witness
            .iter_mut()
            .find(|(id, _)| *id == cosig.witness_id.as_str())
        {
            if cosig.timestamp_unix_seconds > cur.timestamp_unix_seconds {
                *cur = cosig;
            }
        } else {
            by_witness.push((cosig.witness_id.as_str(), cosig));
        }
    }
    let mut merged_cosigs: Vec<WitnessCosignature> =
        by_witness.into_iter().map(|(_, c)| c.clone()).collect();
    if merged_cosigs.len() > MAX_WITNESS_COSIGNATURES {
        sort_stable_by(&mut merged_cosigs, |a, b| {
            b.timestamp_unix_seconds
                .cmp(&a.timestamp_unix_seconds)
                .then_with(|| a.witness_id.cmp(&b.witness_id))
        });
        merged_cosigs.truncate(MAX_WITNESS_COSIGNATURES);
    }
    sort_stable_by(&mut merged_cosigs, |a, b| a.witness_id.cmp(&b.witness_id));
    let mut out = existing.clone();
    out.witness_cosignatures = merged_cosigs;
    out
}

/// Monotonically persists an already-verified [`TransparencyLogPin`] into
/// durable SQLite outside a rolled-back outer workflow savepoint. Never
/// downgrades a newer live pin or relaxes `unwitnessed_checkpoints` `firstSeen`
/// timestamps, and merges refreshed witness cosignatures at equal checkpoints
/// whose roots match.
///
/// # Errors
/// Returns [`RepoError`] on malformed pin fields or SQLite storage failure.
pub fn merge_verified_transparency_log_pin_monotonic<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &TransparencyLogPin,
) -> Result<(), RepoError> {
    validate_transparency_log_pin_fields(
        &verified.log_id,
        &verified.latest_seen_checkpoint,
        verified.latest_witnessed_checkpoint.as_ref(),
        &verified.unwitnessed_checkpoints,
        &verified.updated_at,
    )
    .map_err(RepoError::invalid_input)?;
    run_in_savepoint(storage, "merge_verified_transparency_pin", |tx| {
        let Some(existing) = get_transparency_log_pin(tx, &verified.log_id)? else {
            return write_transparency_log_pin_in_tx(tx, verified);
        };
        let next_seen = if verified.latest_seen_checkpoint.unsigned.tree_size
            > existing.latest_seen_checkpoint.unsigned.tree_size
        {
            verified.latest_seen_checkpoint.clone()
        } else {
            existing.latest_seen_checkpoint.clone()
        };
        let next_witnessed = match (
            existing.latest_witnessed_checkpoint.as_ref(),
            verified.latest_witnessed_checkpoint.as_ref(),
        ) {
            (Some(ex), Some(ver)) if ver.unsigned.tree_size > ex.unsigned.tree_size => {
                Some(ver.clone())
            }
            (Some(ex), Some(ver)) if ver.unsigned.tree_size == ex.unsigned.tree_size => {
                Some(merge_equal_witnessed_checkpoint(ex, ver))
            }
            (None, Some(ver)) => Some(ver.clone()),
            (ex, _) => ex.cloned(),
        };
        let next_wit_size = next_witnessed
            .as_ref()
            .map_or(0, |cp| cp.unsigned.tree_size);
        let mut next_queue = existing.unwitnessed_checkpoints.clone();
        next_queue.prune_witnessed(next_wit_size);
        for entry in verified.unwitnessed_checkpoints.entries() {
            next_queue.record(
                entry.tree_size,
                next_wit_size,
                entry.first_seen_unix_seconds,
            );
        }
        let next_updated = if verified.updated_at > existing.updated_at {
            verified.updated_at.clone()
        } else {
            existing.updated_at.clone()
        };
        let merged = TransparencyLogPin {
            log_id: existing.log_id.clone(),
            latest_seen_checkpoint: next_seen,
            latest_witnessed_checkpoint: next_witnessed,
            unwitnessed_checkpoints: next_queue,
            updated_at: next_updated,
        };
        if merged != existing {
            write_transparency_log_pin_in_tx(tx, &merged)?;
        }
        Ok(())
    })
}

/// Atomically verifies CAS preconditions, equivocation, and monotonicity inside
/// a SQLite savepoint, then advances the durable `transparency_log_pins` row.
///
/// # Errors
/// Returns:
/// - [`RepoError::InvalidInput`] on malformed candidate checkpoints or bounds
/// - [`RepoError::EquivocationDetected`] on any equal-`treeSize` `logRoot` or
///   `mapRoot` disagreement against `expected` or durable storage
/// - [`RepoError::RollbackDetected`] if `candidate_seen` or
///   `candidate_witnessed` regresses below `expected`
/// - [`RepoError::Conflict`] if a concurrent local request moved the durable
///   pin since `expected` was captured (so the caller can reconcile consistency
///   or retry without recording a false security incident)
/// - [`RepoError::CorruptRow`] or [`RepoError::Storage`] on storage failure
pub fn advance_transparency_log_pin_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    advance: &TransparencyLogPinAdvance<'_>,
) -> Result<TransparencyLogPin, RepoError> {
    run_in_savepoint(storage, "advance_transparency_pin", |tx| {
        advance_transparency_log_pin_cas_in_tx(tx, advance)
    })
}

#[cfg(test)]
#[path = "transparency_pins_tests.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[path = "transparency_pin_quorum_tests.rs"]
mod quorum_tests;
