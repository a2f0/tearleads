//! Pure unified multi-log Gate 3 `TransparencyProofEnvelope` verifier
//! enforcing scope-to-`logId` binding, ML-DSA-87 log signatures, `M-of-N`
//! witness quorums, equal-`treeSize` `(logRoot, mapRoot)` equivocation,
//! rollback refusal, RFC 9162 consistency/inclusion proofs, and dual-timer
//! freshness (`15m` normal, `24h` fail-closed ceiling).

use std::collections::BTreeMap;

use super::c2sp::C2spCheckpointNote;
use super::checkpoint::check_checkpoint_pair_equivocation;
use super::envelope_consistency::{
    check_floor_consistency_digests, verify_checkpoint_pair_consistency_digests,
};
pub use super::envelope_consistency::{
    verify_bridge_consistency, verify_checkpoint_pair_consistency,
};
use super::envelope_parse::{LogProofBundle, TransparencyProofEnvelope};
use super::envelope_routing::{check_duplicate_bundle_equivocation, collect_envelope_routing};
pub use super::envelope_types::{
    CheckpointSlot, ConflictingCheckpointRef, ExpectedLogPinAnchor, TransparencyPinAnchor,
    TransparencyProofError, TransparencyProofFailureKind, TransparencyVerificationPolicy,
    VerifiedLeafInclusion, VerifiedLogProofBundle, VerifiedTransparencyProofEnvelope,
};
use super::envelope_types::{
    index_inclusions, map_tree_refusal, parse_digest_slice, parse_expected_anchors,
};
use super::frame::rfc6962_leaf_hash;
use super::freshness::evaluate_transparency_freshness;
use super::leaf::{MAX_TRANSPARENCY_SAFE_INT, TransparencyLeaf};
use super::manifest::{TransparencyTrustManifest, TrustedTransparencyLog};
use super::verify::rfc6962_verify_inclusion;
use super::witness::verify_witness_quorum;
use super::{Checkpoint, Digest, InclusionProof, MAX_CONSISTENCY_PROOF_LEN};
use crate::encode_lower_hex;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

fn verify_required_inclusions(
    trusted_log: &TrustedTransparencyLog,
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    inclusions: &BTreeMap<&str, (u64, Vec<Digest>)>,
    required_leaves: &[&TransparencyLeaf],
    require_witnessed_inclusion: bool,
) -> KeyingResult<Vec<VerifiedLeafInclusion>> {
    let target_note = if require_witnessed_inclusion {
        witnessed_note
    } else {
        current_note
    };
    let target_cp = Checkpoint {
        log_id: &trusted_log.log_id,
        tree_size: target_note.tree_size,
        root_hash: target_note.log_root,
    };
    let mut verified = Vec::with_capacity(required_leaves.len());
    for leaf in required_leaves {
        let frame_bytes = leaf.canonical_frame_bytes()?;
        let leaf_digest = rfc6962_leaf_hash(&frame_bytes);
        let leaf_hash = encode_lower_hex(&leaf_digest);
        let Some((leaf_index, audit_path)) = inclusions.get(leaf_hash.as_str()) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "transparency proof bundle is missing an inclusion proof for a required leaf",
            );
        };
        let proof = InclusionProof {
            tree_size: target_note.tree_size,
            leaf_index: *leaf_index,
            audit_path,
        };
        rfc6962_verify_inclusion(&leaf_digest, &target_cp, &proof).map_err(map_tree_refusal)?;
        verified.push(VerifiedLeafInclusion {
            log_id: trusted_log.log_id.clone(),
            leaf_hash,
            tree_size: target_note.tree_size,
            leaf_index: *leaf_index,
            included_in_witnessed: *leaf_index < witnessed_note.tree_size,
        });
    }
    Ok(verified)
}

fn check_current_against_pins(
    current_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> KeyingResult<()> {
    for anchor in [expected_seen, expected_wit].into_iter().flatten() {
        check_checkpoint_pair_equivocation(anchor, current_note)?;
    }
    if let Some(seen) = expected_seen
        && current_note.tree_size < seen.tree_size
    {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency currentCheckpoint regressed below pinned seen treeSize",
        );
    }
    Ok(())
}

fn check_witnessed_against_pins_and_current(
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> KeyingResult<()> {
    check_checkpoint_pair_equivocation(current_note, witnessed_note)?;
    for anchor in [expected_seen, expected_wit].into_iter().flatten() {
        check_checkpoint_pair_equivocation(anchor, witnessed_note)?;
    }
    if let Some(wit) = expected_wit
        && witnessed_note.tree_size < wit.tree_size
    {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency witnessedCheckpoint regressed below pinned witnessed treeSize",
        );
    }
    if witnessed_note.tree_size > current_note.tree_size {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency witnessedCheckpoint treeSize cannot exceed currentCheckpoint treeSize",
        );
    }
    Ok(())
}

fn verify_bundle_consistency_proofs(
    trusted_log: &TrustedTransparencyLog,
    bundle: &LogProofBundle,
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> Result<(), TransparencyProofError> {
    let lid = trusted_log.log_id.clone();
    let map_parse = |err| {
        TransparencyProofError::from_refusal(Some(lid.clone()), err)
            .with_current_authenticated(true)
            .with_witnessed_authenticated(true)
    };
    let wit_nodes = parse_digest_slice(
        &bundle.witness_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "witnessConsistencyProof",
    )
    .map_err(map_parse)?;
    let client_nodes = parse_digest_slice(
        &bundle.client_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "clientConsistencyProof",
    )
    .map_err(map_parse)?;
    let client_wit_nodes = parse_digest_slice(
        &bundle.client_witness_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "clientWitnessConsistencyProof",
    )
    .map_err(map_parse)?;

    let map_cons = |err| TransparencyProofError::from_consistency_refusal(lid.clone(), err);
    verify_checkpoint_pair_consistency_digests(
        trusted_log,
        witnessed_note,
        current_note,
        &wit_nodes,
    )
    .map_err(map_cons)?;
    check_floor_consistency_digests(trusted_log, expected_seen, current_note, &client_nodes)
        .map_err(map_cons)?;
    check_floor_consistency_digests(trusted_log, expected_wit, witnessed_note, &client_wit_nodes)
        .map_err(map_cons)
}

fn authenticate_bundle_checkpoints(
    trusted_log: &TrustedTransparencyLog,
    bundle: &LogProofBundle,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> Result<(C2spCheckpointNote, C2spCheckpointNote), TransparencyProofError> {
    let lid = &trusted_log.log_id;
    let map_unauth = |err| TransparencyProofError::from_refusal(Some(lid.clone()), err);
    let map_cur_auth = |err| {
        TransparencyProofError::from_refusal(Some(lid.clone()), err)
            .with_current_authenticated(true)
    };
    let map_auth = |err| {
        TransparencyProofError::from_refusal(Some(lid.clone()), err)
            .with_current_authenticated(true)
            .with_witnessed_authenticated(true)
    };
    // Authenticate each checkpoint's ML-DSA-87 signature BEFORE checking genesis
    // and pin invariants so signed forks/rollbacks always carry authenticated
    // evidence flags and are never masked by witness quorum failures.
    let current_note = trusted_log
        .verify_checkpoint_signature_only(&bundle.current_checkpoint)
        .map_err(map_unauth)?;
    trusted_log
        .check_genesis_anchor(&bundle.current_checkpoint)
        .map_err(map_cur_auth)?;
    check_current_against_pins(&current_note, expected_seen, expected_wit).map_err(map_cur_auth)?;

    let witnessed_note = trusted_log
        .verify_checkpoint_signature_only(&bundle.witnessed_checkpoint)
        .map_err(map_cur_auth)?;
    trusted_log
        .check_genesis_anchor(&bundle.witnessed_checkpoint)
        .map_err(map_auth)?;
    check_witnessed_against_pins_and_current(
        &current_note,
        &witnessed_note,
        expected_seen,
        expected_wit,
    )
    .map_err(map_auth)?;
    Ok((current_note, witnessed_note))
}

fn verify_log_proof_bundle_detailed(
    trusted_log: &TrustedTransparencyLog,
    expected: &ExpectedLogPinAnchor,
    bundle: &LogProofBundle,
    required_leaves: &[&TransparencyLeaf],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> Result<VerifiedLogProofBundle, TransparencyProofError> {
    let lid = trusted_log.log_id.clone();
    let map_unauth = |err| TransparencyProofError::from_refusal(Some(lid.clone()), err);
    let map_auth = |err| {
        TransparencyProofError::from_refusal(Some(lid.clone()), err)
            .with_current_authenticated(true)
            .with_witnessed_authenticated(true)
    };
    if now_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return Err(map_unauth(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "now_unix_seconds exceeds safe integer bound",
        )));
    }
    trusted_log.validate().map_err(map_unauth)?;
    if bundle.log_id != trusted_log.log_id {
        return Err(map_unauth(KeyingRefusal::verification(
            KeyingVerificationCode::ObjectMismatch,
            "transparency log proof bundle logId does not match pinned trusted log",
        )));
    }
    let (expected_seen, expected_wit) =
        parse_expected_anchors(trusted_log, expected).map_err(map_unauth)?;
    let (current_note, witnessed_note) = authenticate_bundle_checkpoints(
        trusted_log,
        bundle,
        expected_seen.as_ref(),
        expected_wit.as_ref(),
    )?;

    let witnessed_note_body = witnessed_note.to_note_body().map_err(map_auth)?;
    let verified_quorum = verify_witness_quorum(
        &witnessed_note_body,
        &bundle.witnessed_checkpoint.witness_cosignatures,
        &trusted_log.witnesses,
        trusted_log.required_witnesses,
        now_unix_seconds,
    )
    .map_err(map_auth)?;

    verify_bundle_consistency_proofs(
        trusted_log,
        bundle,
        &current_note,
        &witnessed_note,
        expected_seen.as_ref(),
        expected_wit.as_ref(),
    )?;

    let inclusion_index = index_inclusions(&bundle.inclusions).map_err(map_auth)?;
    let verified_leaves = verify_required_inclusions(
        trusted_log,
        &current_note,
        &witnessed_note,
        &inclusion_index,
        required_leaves,
        policy.require_witnessed_inclusion,
    )
    .map_err(map_auth)?;

    let mut projected_queue = expected.unwitnessed_queue.clone();
    projected_queue.record(
        current_note.tree_size,
        witnessed_note.tree_size,
        now_unix_seconds,
    );
    let freshness = evaluate_transparency_freshness(
        verified_quorum.quorum_cosignature_age_seconds,
        &projected_queue,
        now_unix_seconds,
    );
    if !policy.allow_expired_freshness && !freshness.allows_online_reads() {
        return Err(map_auth(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "transparency witness freshness exceeded 24h fail-closed ceiling",
        )));
    }

    let mut sanitized_current = bundle.current_checkpoint.clone();
    sanitized_current.witness_cosignatures.clear();
    let sanitized_witnessed =
        verified_quorum.strip_unverified_cosignatures(&bundle.witnessed_checkpoint);
    Ok(VerifiedLogProofBundle {
        log_id: lid,
        current_checkpoint: sanitized_current,
        witnessed_checkpoint: sanitized_witnessed,
        verified_quorum,
        freshness,
        projected_unwitnessed_queue: projected_queue,
        verified_leaves,
    })
}

/// Verifies a single [`LogProofBundle`] against a pinned
/// [`TrustedTransparencyLog`], captured `expected` pins, required leaves, and
/// freshness `policy`.
///
/// # Errors
///
/// Refuses fail-closed on any signature, quorum, equivocation, rollback,
/// consistency, inclusion, or expired-freshness failure.
pub fn verify_log_proof_bundle(
    trusted_log: &TrustedTransparencyLog,
    expected: &ExpectedLogPinAnchor,
    bundle: &LogProofBundle,
    required_leaves: &[&TransparencyLeaf],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> KeyingResult<VerifiedLogProofBundle> {
    verify_log_proof_bundle_detailed(
        trusted_log,
        expected,
        bundle,
        required_leaves,
        policy,
        now_unix_seconds,
    )
    .map_err(Into::into)
}

/// Verifies a unified multi-log Gate 3 [`TransparencyProofEnvelope`] against
/// `manifest`, returning structured [`TransparencyProofError`] attribution.
///
/// # Errors
///
/// Returns [`TransparencyProofError`] on any manifest, routing, proof, or
/// freshness failure.
pub fn verify_transparency_proof_envelope_detailed(
    manifest: &TransparencyTrustManifest,
    expected_pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    envelope: &TransparencyProofEnvelope,
    required_leaves: &[TransparencyLeaf],
    required_log_ids: &[&str],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> Result<VerifiedTransparencyProofEnvelope, TransparencyProofError> {
    let routing = collect_envelope_routing(manifest, envelope, required_leaves, required_log_ids)?;
    let leaves_by_log = routing.leaves_by_log;
    let mut first_other = routing.first_routing_error;

    // Evaluate every trusted bundle before returning so routing/pin errors in
    // one bundle never hide a proven security violation in another.
    let mut verified_bundles = BTreeMap::new();
    let mut leaf_results: Vec<Option<VerifiedLeafInclusion>> = vec![None; required_leaves.len()];
    let mut first_violation: Option<TransparencyProofError> = None;
    let mut dup_seen_notes: BTreeMap<&str, Vec<(ConflictingCheckpointRef, C2spCheckpointNote)>> =
        BTreeMap::new();

    for (bundle_idx, log_id, bundle) in routing.bundles {
        let trusted_log = manifest
            .resolve_trusted_log(log_id)
            .map_err(|err| TransparencyProofError::from_refusal(Some(log_id.to_owned()), err))?;
        if routing.duplicate_logs.contains(log_id)
            && first_violation.is_none()
            && let Err(violation) = check_duplicate_bundle_equivocation(
                trusted_log,
                bundle,
                dup_seen_notes.entry(log_id).or_default(),
                bundle_idx,
            )
        {
            first_violation = Some(violation);
        }
        let Some(expected) = expected_pins.get(log_id) else {
            if first_violation.is_none()
                && let Err(err) = authenticate_bundle_checkpoints(trusted_log, bundle, None, None)
                    .and_then(|(c, w)| {
                        verify_bundle_consistency_proofs(trusted_log, bundle, &c, &w, None, None)
                    })
                && err.is_security_violation()
            {
                first_violation = Some(err.with_bundle_index(bundle_idx));
            }
            if first_other.is_none() {
                first_other = Some(
                    TransparencyProofError::from_refusal(
                        Some(log_id.to_owned()),
                        KeyingRefusal::verification(
                            KeyingVerificationCode::MissingDependency,
                            "expected pin anchor was not supplied for transparency logId",
                        ),
                    )
                    .with_bundle_index(bundle_idx),
                );
            }
            continue;
        };
        let indexed_leaves = leaves_by_log.get(log_id).map_or(&[][..], Vec::as_slice);
        let leaf_refs: Vec<&TransparencyLeaf> =
            indexed_leaves.iter().map(|(_, leaf)| *leaf).collect();

        match verify_log_proof_bundle_detailed(
            trusted_log,
            expected,
            bundle,
            &leaf_refs,
            policy,
            now_unix_seconds,
        ) {
            Ok(verified) => {
                for ((orig_idx, _), inclusion) in
                    indexed_leaves.iter().zip(&verified.verified_leaves)
                {
                    if let Some(slot) = leaf_results.get_mut(*orig_idx) {
                        *slot = Some(inclusion.clone());
                    }
                }
                let _ = verified_bundles.insert(log_id.to_owned(), verified);
            }
            Err(err) if err.is_security_violation() => {
                if first_violation.is_none() {
                    first_violation = Some(err.with_bundle_index(bundle_idx));
                }
            }
            Err(err) => {
                if first_other.is_none() {
                    first_other = Some(err.with_bundle_index(bundle_idx));
                }
            }
        }
    }

    if let Some(violation) = first_violation {
        return Err(violation);
    }
    if let Some(other) = first_other {
        return Err(other);
    }

    let verified_leaves: Vec<VerifiedLeafInclusion> = leaf_results.into_iter().flatten().collect();
    if verified_leaves.len() != required_leaves.len() {
        return Err(TransparencyProofError::from_refusal(
            None,
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "transparency proof envelope failed to prove every required leaf",
            ),
        ));
    }
    Ok(VerifiedTransparencyProofEnvelope {
        bundles: verified_bundles,
        verified_leaves,
    })
}

/// Verifies a unified multi-log Gate 3 [`TransparencyProofEnvelope`] against
/// `manifest`, enforcing authoritative scope-to-`logId` routing for every
/// leaf in `required_leaves` and refusing duplicate or unpinned `logId`s.
///
/// # Errors
///
/// Refuses fail-closed on manifest invalidity, unknown/duplicate/missing
/// `logId`s, cross-log leaf replay, or any per-log proof/freshness failure.
pub fn verify_transparency_proof_envelope(
    manifest: &TransparencyTrustManifest,
    expected_pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    envelope: &TransparencyProofEnvelope,
    required_leaves: &[TransparencyLeaf],
    required_log_ids: &[&str],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> KeyingResult<VerifiedTransparencyProofEnvelope> {
    verify_transparency_proof_envelope_detailed(
        manifest,
        expected_pins,
        envelope,
        required_leaves,
        required_log_ids,
        policy,
        now_unix_seconds,
    )
    .map_err(Into::into)
}
