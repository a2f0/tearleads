//! RFC 6962 / RFC 9162 consistency proof helpers shared by the unified Gate 3
//! transparency proof envelope verifier.

use super::c2sp::C2spCheckpointNote;
use super::checkpoint::check_checkpoint_pair_equivocation;
use super::envelope_types::{map_tree_refusal, parse_digest_slice};
use super::frame::digest_from_hex;
use super::manifest::{GenesisSnapshotAnchor, TrustedTransparencyLog};
use super::verify::rfc6962_verify_consistency;
use super::{Checkpoint, ConsistencyProof, Digest, MAX_CONSISTENCY_PROOF_LEN};
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

pub(super) fn verify_checkpoint_pair_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    previous: &C2spCheckpointNote,
    current: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    if previous.origin != trusted_log.log_id || current.origin != trusted_log.log_id {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "consistency proof checkpoint origin does not match pinned trusted log",
        );
    }
    check_checkpoint_pair_equivocation(previous, current)?;
    if previous.tree_size > current.tree_size {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency checkpoint regressed below pinned treeSize",
        );
    }
    let prev_cp = Checkpoint {
        log_id: &previous.origin,
        tree_size: previous.tree_size,
        root_hash: previous.log_root,
    };
    let curr_cp = Checkpoint {
        log_id: &current.origin,
        tree_size: current.tree_size,
        root_hash: current.log_root,
    };
    let proof = ConsistencyProof {
        previous_tree_size: previous.tree_size,
        tree_size: current.tree_size,
        node_hashes,
    };
    rfc6962_verify_consistency(&prev_cp, &curr_cp, &proof).map_err(map_tree_refusal)
}

/// Verifies directional RFC 6962 consistency (`previous -> current`) and exact
/// equal-`treeSize` `(logRoot, mapRoot)` equality for two checkpoint notes on
/// `trusted_log`.
///
/// # Errors
///
/// Refuses with `object_mismatch`, `equivocation`, `rollback`,
/// `invalid_shape`, `missing_dependency`, or `hash_mismatch`.
pub fn verify_checkpoint_pair_consistency(
    trusted_log: &TrustedTransparencyLog,
    previous: &C2spCheckpointNote,
    current: &C2spCheckpointNote,
    consistency_proof_hex: &[String],
) -> KeyingResult<()> {
    let node_hashes = parse_digest_slice(
        consistency_proof_hex,
        MAX_CONSISTENCY_PROOF_LEN,
        "transparency consistency proof",
    )?;
    verify_checkpoint_pair_consistency_digests(trusted_log, previous, current, &node_hashes)
}

/// Verifies a bridge RFC 6962 consistency proof between `min(a, b)` and
/// `max(a, b)` (checking exact `(logRoot, mapRoot)` equality when equal-size),
/// used to reconcile a concurrent durable pin advance without overwriting pins
/// solely from `requestPin -> response`.
///
/// # Errors
///
/// Refuses with `object_mismatch`, `equivocation`, `invalid_shape`,
/// `missing_dependency`, or `hash_mismatch`.
pub fn verify_bridge_consistency(
    trusted_log: &TrustedTransparencyLog,
    a: &C2spCheckpointNote,
    b: &C2spCheckpointNote,
    consistency_proof_hex: &[String],
) -> KeyingResult<()> {
    let (older, newer) = if a.tree_size <= b.tree_size {
        (a, b)
    } else {
        (b, a)
    };
    verify_checkpoint_pair_consistency(trusted_log, older, newer, consistency_proof_hex)
}

/// Verifies RFC 6962 consistency from a pinned [`GenesisSnapshotAnchor`] to
/// `target_note` comparing ONLY `logRoot` at `genesisTreeSize` (genesis anchors
/// do not commit a `mapRoot`, so Option A+/B checkpoints at `genesisTreeSize`
/// with `mapRoot: Some` are valid).
fn verify_genesis_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    genesis: &GenesisSnapshotAnchor,
    target_note: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    let genesis_root = digest_from_hex(&genesis.log_root).ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "genesisSnapshotAnchor.logRoot must be 64-character lowercase hex",
        )
    })?;
    let prev_cp = Checkpoint {
        log_id: &trusted_log.log_id,
        tree_size: genesis.tree_size,
        root_hash: genesis_root,
    };
    let curr_cp = Checkpoint {
        log_id: &target_note.origin,
        tree_size: target_note.tree_size,
        root_hash: target_note.log_root,
    };
    let proof = ConsistencyProof {
        previous_tree_size: genesis.tree_size,
        tree_size: target_note.tree_size,
        node_hashes,
    };
    rfc6962_verify_consistency(&prev_cp, &curr_cp, &proof).map_err(map_tree_refusal)
}

pub(super) fn check_floor_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    expected_pin: Option<&C2spCheckpointNote>,
    target_note: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    if let Some(pin) = expected_pin {
        if pin.tree_size > 0 {
            return verify_checkpoint_pair_consistency_digests(
                trusted_log,
                pin,
                target_note,
                node_hashes,
            );
        }
    } else if trusted_log.genesis_anchor.tree_size > 0 {
        return verify_genesis_consistency_digests(
            trusted_log,
            &trusted_log.genesis_anchor,
            target_note,
            node_hashes,
        );
    }
    if !node_hashes.is_empty() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency consistency proof from empty tree must be empty",
        );
    }
    Ok(())
}
